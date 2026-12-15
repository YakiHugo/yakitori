import { expect, it } from "vitest"
import type {
  EngineEvent,
  EngineSessionSnapshot,
} from "../../src/protocol/engine.ts"
import {
  createEngineSessionProjection,
  projectEngineSession,
} from "../../src/shared/acp-execution-view.ts"

function snapshot(events: EngineEvent[]): EngineSessionSnapshot {
  return {
    session: {
      id: "local",
      engineId: "acp",
      cwd: "/project",
      createdAt: 1,
      updatedAt: 1,
    },
    requests: [],
    events: events.map((event, index) => ({
      seq: index + 1,
      createdAt: 1,
      event,
    })),
    history: "observed",
  }
}

function replay(sessionUpdate: string, text: string): EngineEvent {
  return {
    type: "session.update",
    replayed: true,
    update: { sessionUpdate, content: { type: "text", text } },
  }
}

const initialized: EngineEvent = {
  type: "session.update",
  update: { sessionUpdate: "session_initialized", replayedUpdateCount: 2 },
}

it.each([
  "New",
  "Earlier",
])("keeps a later local turn (%s) after the imported history even when texts match", (text) => {
  const session = snapshot([
    replay("user_message_chunk", "Earlier"),
    replay("agent_message_chunk", "OK"),
    initialized,
    { type: "input.submitted", requestId: "local-input", turnId: "turn", text },
    { type: "message.delta", turnId: "turn", channel: "assistant", text: "OK" },
    { type: "turn.status", turnId: "turn", status: "completed" },
    {
      type: "session.update",
      update: { sessionUpdate: "session_initialized", replayedUpdateCount: 0 },
    },
  ])
  const expected = [
    { kind: "user_input", text: "Earlier" },
    { kind: "assistant", text: "OK" },
    { kind: "user_input", text, inputId: "local-input" },
    { kind: "assistant", text: "OK", turnId: "turn" },
  ]
  expect(projectEngineSession(session).executionView.entries).toMatchObject(
    expected,
  )
  // Reconnect first returns the old history, then catches up with the local turn.
  const retry = snapshot([
    ...session.events.map(({ event }) => event),
    replay("user_message_chunk", "Earlier"),
    replay("agent_message_chunk", "OK"),
    initialized,
  ])
  expect(projectEngineSession(retry).executionView.entries).toMatchObject(
    expected,
  )
  const current = snapshot([
    ...retry.events.map(({ event }) => event),
    replay("user_message_chunk", "Earlier"),
    replay("agent_message_chunk", "OK"),
    replay("user_message_chunk", text),
    replay("agent_message_chunk", "OK"),
    {
      type: "session.update",
      update: { sessionUpdate: "session_initialized", replayedUpdateCount: 4 },
    },
  ])
  expect(projectEngineSession(current).executionView.entries).toMatchObject(
    expected,
  )
})

it("keeps the last complete replay visible and discards an interrupted prefix on retry", () => {
  const session = snapshot([
    replay("user_message_chunk", "First"),
    replay("agent_message_chunk", "Saved"),
    initialized,
    replay("user_message_chunk", "Incomplete"),
    replay("user_message_chunk", "Next"),
    replay("agent_message_chunk", "Updated"),
    initialized,
  ])
  const projection = createEngineSessionProjection()
  for (const [index, event] of session.events.entries()) {
    projection.append([event])
    const expected =
      index < 2 ? [] : index < 6 ? ["First", "Saved"] : ["Next", "Updated"]
    const live = projection.view(session)
    expect(
      live.executionView.entries.map((entry) => "text" in entry && entry.text),
    ).toEqual(expected)
    expect(live).toEqual(
      projectEngineSession({
        ...session,
        events: session.events.slice(0, index + 1),
      }),
    )
  }
})

it("projects ACP MCP tool calls as mcp_tool_call instead of command_execution", () => {
  const session = snapshot([
    { type: "turn.status", turnId: "turn_1", status: "running" },
    {
      type: "session.update",
      turnId: "turn_1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_computer",
        name: "call_mcp_tool",
        kind: "execute",
        title: "MCP Tool observe",
        status: "completed",
        rawInput: {
          ServerName: "computer",
          ToolName: "observe",
          Arguments: { action: "observe", mode: "both", pid: 42 },
        },
      },
    },
    {
      type: "session.update",
      turnId: "turn_1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_string_args",
        name: "call_mcp_tool",
        kind: "execute",
        title: "MCP Tool search",
        status: "completed",
        args: {
          ServerName: "docs",
          ToolName: "search",
          Arguments: JSON.stringify({ query: "acp" }),
        },
      },
    },
    {
      type: "session.update",
      turnId: "turn_1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_prefixed",
        name: "mcp__computer__input",
        kind: "execute",
        status: "completed",
        rawInput: { action: "click", element: 7 },
      },
    },
  ])
  expect(projectEngineSession(session).executionView.entries).toMatchObject([
    {
      kind: "tool",
      execution: {
        type: "mcp_tool_call",
        name: "computer__observe",
        server: "computer",
        tool: "observe",
        arguments: { action: "observe", mode: "both", pid: 42 },
        input: { action: "observe", mode: "both", pid: 42 },
      },
    },
    {
      kind: "tool",
      execution: {
        type: "mcp_tool_call",
        name: "docs__search",
        server: "docs",
        tool: "search",
        arguments: { query: "acp" },
        input: { query: "acp" },
      },
    },
    {
      kind: "tool",
      execution: {
        type: "mcp_tool_call",
        name: "computer__input",
        server: "computer",
        tool: "input",
        arguments: { action: "click", element: 7 },
        input: { action: "click", element: 7 },
      },
    },
  ])
})
