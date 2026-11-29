import Anthropic from "@anthropic-ai/sdk"
import OpenAI from "openai"
import { describe, expect, it } from "vitest"
import { toAnthropicMessages } from "../../src/runtime/providers/anthropic-provider.ts"
import {
  type ModelRequest,
  ModelStopReason,
  type ModelStreamEvent,
  type StreamFn,
} from "../../src/runtime/models/model.ts"
import { createModelRequestStream } from "../../src/runtime/models/model-request.ts"
import {
  createOpenAIProvider,
  toOpenAIInput,
} from "../../src/runtime/providers/openai-provider.ts"
import {
  grokResponsesProfile,
  type OpenAIResponsesProfile,
} from "../../src/runtime/providers/openai-responses-profiles.ts"
import { persistModelMessages } from "../support/persist-model-messages.ts"
import { createAnthropicTestStream } from "./anthropic-test-stream.ts"

describe("provider output completeness", () => {
  it("streams and commits a provider search as read-only activity and keeps its native replay", async () => {
    const search = {
      type: "web_search_call",
      id: "search_1",
      status: "completed",
      action: {
        type: "search",
        query: "example query",
        sources: [{ type: "url", url: "https://example.test/" }],
      },
    }
    const events = await collect(
      openaiStream([
        {
          type: "response.output_item.added",
          output_index: 0,
          item: { ...search, status: "in_progress" },
        },
        { type: "response.output_item.done", output_index: 0, item: search },
        openaiFinish(undefined, [search]),
      ]),
      request("openai"),
    )
    const tool = {
      type: "hosted_tool",
      id: "search_1",
      kind: "web_search",
      status: "completed",
      label: "example query",
      detail: "https://example.test/",
    }
    expect(events.filter((event) => event.type === "hosted_tool")).toEqual([
      { type: "hosted_tool", tool: { ...tool, status: "running" } },
      { type: "hosted_tool", tool },
    ])
    expect(events.find((event) => event.type === "output_item")).toMatchObject({
      content: [tool],
      native: [{ value: search }],
    })
    expect(events.at(-1)).toMatchObject({
      type: "response",
      response: { content: [tool], stopReason: ModelStopReason.EndTurn },
    })
  })

  it("holds split control tokens in a Responses stream and remaps citation spans on commit", async () => {
    const marker = "\uE200cite\uE202turn0search0\uE201"
    const rawText = `See ${marker}report<|eos|>`
    const reportStart = rawText.indexOf("report")
    const item = {
      type: "message",
      id: "answer",
      role: "assistant",
      status: "completed",
      content: [
        {
          type: "output_text",
          text: rawText,
          annotations: [
            {
              type: "url_citation",
              title: "A report",
              url: "https://example.test/report",
              start_index: reportStart,
              end_index: reportStart + "report".length,
            },
            {
              type: "url_citation",
              title: "Marker source",
              url: "https://example.test/marker",
              start_index: "See ".length,
              end_index: reportStart,
            },
          ],
        },
      ],
    }
    const events = await collect(
      openaiStream([
        ...[
          "See \uE200ci",
          "te\uE202turn0",
          "search0\uE201report<|",
          "eos|>",
        ].map((delta) => ({
          type: "response.output_text.delta",
          item_id: "answer",
          output_index: 0,
          content_index: 0,
          delta,
        })),
        { type: "response.output_item.done", output_index: 0, item },
        openaiFinish(undefined, [item]),
      ]),
      request("openai"),
    )
    expect(
      events.flatMap((event) => (event.type === "delta" ? [event.text] : [])),
    ).toEqual(["See ", "report"])
    const expected = {
      content: [
        {
          type: "text",
          text: "See report",
          annotations: [
            {
              kind: "url",
              title: "A report",
              url: "https://example.test/report",
              responseSpan: { start: 4, end: 10 },
            },
            {
              kind: "url",
              title: "Marker source",
              url: "https://example.test/marker",
            },
          ],
        },
      ],
      native: [{ value: item }],
    }
    expect(events.find((event) => event.type === "output_item")).toMatchObject(
      expected,
    )
    expect(events.at(-1)).toMatchObject({
      type: "response",
      response: expected,
    })
  })

  it("keeps raw and summary positions separate and displays encrypted-only reasoning on completion", async () => {
    const item = {
      type: "reasoning",
      id: "thought",
      summary: [
        { type: "summary_text", text: "**Inspecting output**" },
        { type: "summary_text", text: "**Checking persistence**" },
      ],
    }
    const encrypted = {
      type: "reasoning",
      id: "encrypted",
      summary: [],
      encrypted_content: "opaque",
    }
    const events = await collect(
      openaiStream([
        {
          type: "response.reasoning_summary_text.delta",
          item_id: "thought",
          output_index: 0,
          summary_index: 0,
          delta: "**Inspecting output**",
        },
        {
          type: "response.content_part.added",
          item_id: "thought",
          output_index: 0,
          content_index: 0,
          part: { type: "reasoning_text", text: "" },
        },
        {
          type: "response.reasoning_text.delta",
          item_id: "thought",
          output_index: 0,
          content_index: 0,
          delta: "Raw ",
        },
        {
          type: "response.reasoning_text.done",
          item_id: "thought",
          output_index: 0,
          content_index: 0,
          text: "Raw reasoning.",
        },
        {
          type: "response.content_part.done",
          item_id: "thought",
          output_index: 0,
          content_index: 0,
          part: { type: "reasoning_text", text: "Raw reasoning." },
        },
        {
          type: "response.content_part.done",
          item_id: "thought",
          output_index: 0,
          content_index: 1,
          part: { type: "reasoning_text", text: "Snapshot reasoning." },
        },
        {
          type: "response.reasoning_summary_text.delta",
          item_id: "thought",
          output_index: 0,
          summary_index: 1,
          delta: "**Checking persistence**",
        },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.output_item.done", output_index: 1, item: encrypted },
        openaiFinish(undefined, []),
      ]),
      request("openai"),
    )
    expect(
      events.filter((event) => event.type === "reasoning_delta"),
    ).toMatchObject([
      { itemId: "thought", partIndex: 0, format: "summary" },
      { itemId: "thought", partIndex: 0, format: "raw", text: "Raw " },
      {
        itemId: "thought",
        partIndex: 0,
        format: "raw",
        text: "reasoning.",
      },
      {
        itemId: "thought",
        partIndex: 1,
        format: "raw",
        text: "Snapshot reasoning.",
      },
      { itemId: "thought", partIndex: 1, format: "summary" },
    ])
    expect(events.find((event) => event.type === "output_item")).toMatchObject({
      content: [
        {
          type: "reasoning",
          text: "**Inspecting output**",
          format: "summary",
        },
        {
          type: "reasoning",
          text: "**Checking persistence**",
          format: "summary",
        },
        { type: "reasoning", text: "Raw reasoning.", format: "raw" },
        {
          type: "reasoning",
          text: "Snapshot reasoning.",
          format: "raw",
        },
      ],
      native: [{ value: item }],
    })
    expect(
      events.find(
        (event) => event.type === "output_item" && event.itemId === "encrypted",
      ),
    ).toMatchObject({
      content: [{ type: "reasoning", text: "", format: "redacted" }],
      native: [{ value: encrypted }],
    })
    const final = events.at(-1)
    if (final?.type !== "response") throw new Error("Missing response")
    expect(final.response.content).toEqual(
      events.flatMap((event) =>
        event.type === "output_item" ? event.content : [],
      ),
    )
  })

  it("recognizes explicit progress-update thinking without changing its native replay", async () => {
    const events = await collect(
      anthropicStream([
        anthropicStart(),
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "", signature: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: {
            type: "thinking_delta",
            thinking: "Checking persistence next.",
          },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "opaque" },
        },
        { type: "content_block_stop", index: 0 },
        ...anthropicFinish("end_turn"),
      ]),
      {
        ...request("anthropic"),
        providerOptions: {
          provider: "anthropic",
          wireApi: "anthropic_messages",
          body: { thinking: { type: "adaptive", display: "updates" } },
        },
      },
    )
    expect(events.find((event) => event.type === "delta")).toMatchObject({
      purpose: "commentary",
      text: "Checking persistence next.",
    })
    expect(events.find((event) => event.type === "output_item")).toMatchObject({
      content: [
        {
          type: "text",
          purpose: "commentary",
          text: "Checking persistence next.",
        },
      ],
      native: [
        {
          value: {
            type: "thinking",
            thinking: "Checking persistence next.",
            signature: "opaque",
          },
        },
      ],
    })
  })

  it.each([
    '{"path":"b.txt","content":"hello"',
    '{"path":"b.txt","content":"hel',
  ])("keeps the committed Anthropic prefix and rejects an unfinished tool input (%s)", async (input) => {
    const stream = anthropicStream([
      anthropicStart(),
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "Inspecting." },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "content_block_start",
        index: 1,
        content_block: {
          type: "tool_use",
          id: "call_done",
          name: "read_file",
          input: {},
        },
      },
      {
        type: "content_block_delta",
        index: 1,
        delta: { type: "input_json_delta", partial_json: '{"path":"a.txt"}' },
      },
      { type: "content_block_stop", index: 1 },
      {
        type: "content_block_start",
        index: 2,
        content_block: {
          type: "tool_use",
          id: "call_tail",
          name: "write_file",
          input: {},
        },
      },
      {
        type: "content_block_delta",
        index: 2,
        delta: { type: "input_json_delta", partial_json: input },
      },
      { type: "content_block_stop", index: 2 },
      ...anthropicFinish("max_tokens"),
    ])
    const events = await collect(stream, request("anthropic"))
    const prefix = [
      { type: "text", text: "Inspecting." },
      {
        type: "tool_call",
        id: "call_done",
        name: "read_file",
        input: { path: "a.txt" },
      },
    ]
    expect(
      events
        .filter((event) => event.type === "output_item")
        .flatMap((event) => event.content),
    ).toEqual(prefix)
    expect(events.at(-1)).toMatchObject({
      type: "response",
      response: {
        stopReason: ModelStopReason.Length,
        lengthReason: "output",
        rawStopReason: "max_tokens",
        incompleteToolCalls: true,
        content: prefix,
        usage: { inputTokens: 7, outputTokens: 12 },
      },
    })
  })

  it("publishes an Anthropic call before the provider delivers its terminal event", async () => {
    let controller: ReadableStreamDefaultController<Uint8Array> | undefined
    const body = new ReadableStream<Uint8Array>({
      start(value) {
        controller = value
        value.enqueue(
          new TextEncoder().encode(
            sse([
              anthropicStart(),
              {
                type: "content_block_start",
                index: 0,
                content_block: {
                  type: "tool_use",
                  id: "call_done",
                  name: "read_file",
                  input: {},
                },
              },
              {
                type: "content_block_delta",
                index: 0,
                delta: {
                  type: "input_json_delta",
                  partial_json: '{"path":"a.txt"}',
                },
              },
              { type: "content_block_stop", index: 0 },
            ]),
          ),
        )
      },
    })
    const stream = createAnthropicTestStream({
      apiKey: "test",
      model: "claude-test",
      client: new Anthropic({
        apiKey: "test",
        maxRetries: 0,
        fetch: async () =>
          new Response(body, {
            headers: { "content-type": "text/event-stream" },
          }),
      }),
    })
    const iterator = stream(request("anthropic"))[Symbol.asyncIterator]()
    const first = await iterator.next()
    expect(first.value).toMatchObject({
      type: "output_item",
      content: [
        { type: "tool_call", id: "call_done", input: { path: "a.txt" } },
      ],
    })
    if (controller === undefined) throw new Error("Missing stream controller")
    controller.enqueue(
      new TextEncoder().encode(sse(anthropicFinish("max_tokens"))),
    )
    controller.close()
    expect((await iterator.next()).value).toMatchObject({
      type: "response",
      response: {
        stopReason: ModelStopReason.Length,
        content: [{ type: "tool_call", id: "call_done" }],
      },
    })
    expect(await iterator.next()).toMatchObject({ done: true })
  })

  it("retains partial Anthropic text without claiming an open block is complete", async () => {
    const events = await collect(
      anthropicStream([
        anthropicStart(),
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "An unfinished answer" },
        },
        ...anthropicFinish("max_tokens"),
      ]),
      request("anthropic"),
    )
    expect(
      events.filter((event) => event.type === "output_item"),
    ).toMatchObject([])
    expect(events.at(-1)).toMatchObject({
      type: "response",
      response: {
        stopReason: ModelStopReason.Length,
        content: [{ type: "text", text: "An unfinished answer" }],
      },
    })
  })

  it("replays the final complete Anthropic signature rather than concatenating snapshots", async () => {
    const events = await collect(
      anthropicStream([
        anthropicStart(),
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "", signature: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Inspect files" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "earlier_signature" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "complete_signature" },
        },
        { type: "content_block_stop", index: 0 },
        ...anthropicFinish("end_turn"),
      ]),
      { ...request("anthropic"), continuationScope: "backend_1" },
    )
    const terminal = events.at(-1)
    if (terminal?.type !== "response") throw new Error("Missing response")
    const history = await persistModelMessages([
      {
        role: "assistant",
        content: terminal.response.content,
        ...(terminal.response.native === undefined
          ? {}
          : { native: terminal.response.native }),
      },
    ])
    expect(history[0]).toMatchObject({
      native: [
        {
          value: {
            type: "thinking",
            thinking: "Inspect files",
            signature: "complete_signature",
          },
        },
      ],
    })
    expect(
      toAnthropicMessages(
        history,
        true,
        undefined,
        "anthropic",
        "backend_1",
        new Map(),
        "test-model",
      ),
    ).toEqual([
      {
        role: "assistant",
        content: [
          {
            type: "thinking",
            thinking: "Inspect files",
            signature: "complete_signature",
          },
        ],
      },
    ])
  })

  it.each([
    undefined,
    "partial_signature",
  ])("preserves open Anthropic thinking without replaying its unproven signature (%s)", async (signature) => {
    const events = await collect(
      anthropicStream([
        anthropicStart(),
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "", signature: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Partial reasoning" },
        },
        ...(signature === undefined
          ? []
          : [
              {
                type: "content_block_delta",
                index: 0,
                delta: { type: "signature_delta", signature },
              },
            ]),
        ...anthropicFinish("max_tokens"),
      ]),
      { ...request("anthropic"), continuationScope: "backend_1" },
    )
    const terminal = events.at(-1)
    if (terminal?.type !== "response") throw new Error("Missing response")
    expect(terminal.response.content).toEqual([
      { type: "reasoning", text: "Partial reasoning", format: "raw" },
    ])
    expect(terminal.response.native).toEqual([])
    const history = await persistModelMessages([
      {
        role: "assistant",
        content: terminal.response.content,
        ...(terminal.response.native === undefined
          ? {}
          : { native: terminal.response.native }),
      },
    ])
    expect(
      toAnthropicMessages(
        history,
        true,
        undefined,
        "anthropic",
        "backend_1",
        new Map(),
        "test-model",
      ),
    ).toEqual([])
  })

  it("drops unsigned native thinking while retaining valid native text during replay", async () => {
    const history = await persistModelMessages([
      {
        role: "assistant",
        content: [
          { type: "text", text: "Visible" },
          { type: "reasoning", text: "Partial reasoning" },
        ],
        native: [
          {
            provider: "anthropic",
            model: "test-model",
            wireApi: "anthropic_messages",
            scope: "backend_1",
            value: { type: "text", text: "Visible" },
          },
          {
            provider: "anthropic",
            model: "test-model",
            wireApi: "anthropic_messages",
            scope: "backend_1",
            value: { type: "thinking", thinking: "Partial reasoning" },
          },
        ],
      },
    ])

    expect(
      toAnthropicMessages(
        history,
        true,
        undefined,
        "anthropic",
        "backend_1",
        new Map(),
        "test-model",
      ),
    ).toEqual([
      { role: "assistant", content: [{ type: "text", text: "Visible" }] },
    ])
  })

  it("rejects an Anthropic signature delta for a non-thinking block", async () => {
    const events = await collect(
      anthropicStream([
        anthropicStart(),
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "signature_delta", signature: "misplaced_signature" },
        },
      ]),
      request("anthropic"),
    )
    expect(events.at(-1)).toMatchObject({
      type: "failure",
      failure: { kind: "protocol_error" },
      usage: { inputTokens: 7, outputTokens: 0 },
    })
  })

  it.each([
    null,
    "unknown",
  ])("fails an unsupported Anthropic terminal reason explicitly (%s)", async (reason) => {
    const events = await collect(
      anthropicStream([anthropicStart(), ...anthropicFinish(reason)]),
      request("anthropic"),
    )
    expect(events.at(-1)).toMatchObject({
      type: "failure",
      failure: { kind: "protocol_error" },
      usage: { inputTokens: 7, outputTokens: 12 },
    })
    expect(events.some((event) => event.type === "response")).toBe(false)
  })

  it.each([
    ["refusal", ModelStopReason.ContentFilter, undefined],
    ["model_context_window_exceeded", ModelStopReason.Length, "context"],
  ])("distinguishes Anthropic refusals and exhausted context (%s)", async (reason, stopReason, lengthReason) => {
    const events = await collect(
      anthropicStream([
        anthropicStart(),
        {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "Provider explanation" },
        },
        { type: "content_block_stop", index: 0 },
        ...anthropicFinish(reason),
      ]),
      request("anthropic"),
    )
    const terminal = events.at(-1)
    expect(terminal).toMatchObject({
      type: "response",
      response: {
        stopReason,
        rawStopReason: reason,
        content: [{ type: "text", text: "Provider explanation" }],
      },
    })
    if (terminal?.type !== "response") throw new Error("Missing response")
    expect(terminal.response.lengthReason).toBe(lengthReason)
  })

  it.each([
    "anthropic",
    "openai",
  ])("preserves %s filtered text and discards its unfinished tool tail", async (provider) => {
    const text = "Cannot help with that."
    const frames =
      provider === "anthropic"
        ? [
            anthropicStart(),
            {
              type: "content_block_start",
              index: 0,
              content_block: { type: "text", text: "" },
            },
            {
              type: "content_block_delta",
              index: 0,
              delta: { type: "text_delta", text },
            },
            { type: "content_block_stop", index: 0 },
            {
              type: "content_block_start",
              index: 1,
              content_block: {
                type: "tool_use",
                id: "call_tail",
                name: "write_file",
                input: {},
              },
            },
            {
              type: "content_block_delta",
              index: 1,
              delta: {
                type: "input_json_delta",
                partial_json: '{"path":"unfinished.txt"}',
              },
            },
            ...anthropicFinish("refusal"),
          ]
        : [
            {
              type: "response.output_item.added",
              output_index: 0,
              item: {
                type: "message",
                id: "message_filtered",
                role: "assistant",
                status: "in_progress",
                content: [],
              },
            },
            {
              type: "response.output_text.delta",
              output_index: 0,
              content_index: 0,
              item_id: "message_filtered",
              delta: text,
            },
            {
              type: "response.output_item.added",
              output_index: 1,
              item: {
                type: "function_call",
                id: "tool_tail",
                call_id: "call_tail",
                name: "write_file",
                arguments: '{"path":"unfinished.txt"',
                status: "in_progress",
              },
            },
            openaiFinish("content_filter"),
          ]
    const events = await collect(
      provider === "anthropic" ? anthropicStream(frames) : openaiStream(frames),
      request(provider),
    )
    expect(
      events
        .filter((event) => event.type === "output_item")
        .flatMap((event) => event.content)
        .filter((block) => block.type === "tool_call"),
    ).toEqual([])
    expect(events.at(-1)).toMatchObject({
      type: "response",
      response: {
        stopReason: ModelStopReason.ContentFilter,
        incompleteToolCalls: true,
        content: [{ type: "text", text }],
        usage: { inputTokens: 7, outputTokens: 12 },
      },
    })
  })

  it("treats a missing Anthropic message terminal as a disconnected stream", async () => {
    const transport = anthropicStream([
      anthropicStart(),
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "A complete prefix" },
      },
      { type: "content_block_stop", index: 0 },
    ])
    const stream = createModelRequestStream(transport, {
      wireApi: "anthropic_messages",
      maxAttempts: 1,
    })
    const events = await collect(stream, request("anthropic"))
    expect(events[0]).toMatchObject({
      type: "output_item",
      content: [{ type: "text", text: "A complete prefix" }],
    })
    expect(events.at(-1)).toMatchObject({
      type: "failure",
      failure: { kind: "stream_disconnected", outputObserved: true },
    })
  })

  it("keeps OpenAI completed calls and partial deltas when a length terminal omits its output", async () => {
    const complete = {
      type: "function_call",
      id: "item_done",
      call_id: "call_done",
      name: "read_file",
      arguments: '{"path":"a.txt"}',
      status: "completed",
    }
    const events = await collect(
      openaiStream([
        { type: "response.output_item.done", output_index: 0, item: complete },
        {
          type: "response.output_text.delta",
          item_id: "item_text",
          output_index: 1,
          content_index: 0,
          delta: "Partial answer",
        },
        {
          type: "response.output_item.added",
          output_index: 2,
          item: {
            type: "function_call",
            id: "item_tail",
            call_id: "call_tail",
            name: "write_file",
            arguments: '{"path":"b.txt"',
            status: "in_progress",
          },
        },
        openaiFinish("max_output_tokens"),
      ]),
      request("codex"),
    )
    expect(
      events.filter((event) => event.type === "output_item"),
    ).toMatchObject([
      {
        type: "output_item",
        itemId: "item_done",
        content: [
          {
            type: "tool_call",
            id: "call_done",
            name: "read_file",
            input: { path: "a.txt" },
          },
        ],
      },
    ])
    expect(events.at(-1)).toMatchObject({
      type: "response",
      response: {
        stopReason: ModelStopReason.Length,
        lengthReason: "unknown",
        incompleteToolCalls: true,
        content: [
          {
            type: "tool_call",
            id: "call_done",
            name: "read_file",
            input: { path: "a.txt" },
          },
          { type: "text", text: "Partial answer" },
        ],
      },
    })
  })

  it.each([
    {
      name: "an incomplete function item",
      type: "function_call",
      status: "incomplete",
      arguments: '{"path":"b.txt"}',
      completed: true,
    },
    {
      name: "incomplete function JSON",
      type: "function_call",
      status: "completed",
      arguments: '{"path":"b.txt"',
      completed: true,
    },
    {
      name: "a non-finite function value",
      type: "function_call",
      status: "completed",
      arguments: "1e400",
      completed: true,
    },
    {
      name: "a pending custom item",
      type: "custom_tool_call",
      input: "*** Begin Patch",
      completed: false,
    },
    {
      name: "non-string custom input",
      type: "custom_tool_call",
      status: "completed",
      input: { patch: "*** Begin Patch" },
      completed: true,
    },
  ])("does not commit or replay $name", async ({
    name: _name,
    completed,
    ...value
  }) => {
    const item = {
      id: "item_tail",
      call_id: "call_tail",
      name: value.type === "function_call" ? "read_file" : "apply_patch",
      ...value,
    }
    const events = await collect(
      openaiStream([
        {
          type: completed
            ? "response.output_item.done"
            : "response.output_item.added",
          output_index: 0,
          item,
        },
        openaiFinish("max_output_tokens", completed ? [item] : []),
      ]),
      { ...request("openai"), continuationScope: "account" },
    )
    expect(events.filter((event) => event.type === "output_item")).toEqual([])
    const terminal = events.at(-1)
    expect(terminal).toMatchObject({
      type: "response",
      response: {
        stopReason: ModelStopReason.Length,
        incompleteToolCalls: true,
        content: [],
      },
    })
    if (terminal?.type !== "response") throw new Error("Missing response")
    expect(terminal.response.native).toEqual([])
    const history = await persistModelMessages([
      {
        role: "assistant",
        content: terminal.response.content,
        ...(terminal.response.native === undefined
          ? {}
          : { native: terminal.response.native }),
      },
    ])
    expect(
      toOpenAIInput(
        history,
        true,
        "openai",
        "account",
        new Map(),
        "test-model",
      ),
    ).toEqual([])
  })

  it("replays a custom OpenAI call completed by its output item without a status", async () => {
    const item = {
      type: "custom_tool_call",
      id: "item_done",
      call_id: "call_done",
      name: "apply_patch",
      input: "*** Begin Patch",
    }
    const events = await collect(
      openaiStream([
        { type: "response.output_item.done", output_index: 0, item },
        openaiFinish("max_output_tokens"),
      ]),
      { ...request("openai"), continuationScope: "account" },
    )
    expect(events.find((event) => event.type === "output_item")).toMatchObject({
      content: [
        {
          type: "tool_call",
          id: "call_done",
          name: "apply_patch",
          input: "*** Begin Patch",
          toolKind: "custom",
        },
      ],
      native: [{ value: item }],
    })
    const terminal = events.at(-1)
    if (terminal?.type !== "response") throw new Error("Missing response")
    const history = await persistModelMessages([
      {
        role: "assistant",
        content: terminal.response.content,
        ...(terminal.response.native === undefined
          ? {}
          : { native: terminal.response.native }),
      },
    ])
    expect(
      toOpenAIInput(
        history,
        true,
        "openai",
        "account",
        new Map(),
        "test-model",
      ),
    ).toEqual([item])
  })

  it("merges OpenAI deltas and authoritative terminal text once", async () => {
    const item = {
      type: "message",
      id: "item_text",
      role: "assistant",
      status: "incomplete",
      content: [
        { type: "output_text", text: "Partial answer", annotations: [] },
      ],
    }
    const events = await collect(
      openaiStream([
        {
          type: "response.output_text.delta",
          item_id: "item_text",
          output_index: 0,
          content_index: 0,
          delta: "Partial",
        },
        {
          type: "response.output_text.delta",
          item_id: "item_text",
          output_index: 0,
          content_index: 0,
          delta: " answer",
        },
        openaiFinish("max_output_tokens", [item]),
      ]),
      request("openai"),
    )
    expect(events.at(-1)).toMatchObject({
      type: "response",
      response: { content: [{ type: "text", text: "Partial answer" }] },
    })
  })

  it("retains refusal deltas as OpenAI refusal content", async () => {
    const events = await collect(
      openaiStream([
        {
          type: "response.refusal.delta",
          item_id: "refusal",
          output_index: 0,
          content_index: 0,
          delta: "Cannot help",
        },
        openaiFinish(undefined),
      ]),
      request("openai"),
    )
    expect(events.find((event) => event.type === "delta")).toMatchObject({
      text: "Cannot help",
      refusal: true,
    })
    expect(events.at(-1)).toMatchObject({
      type: "response",
      response: {
        stopReason: ModelStopReason.ContentFilter,
        rawStopReason: "refusal",
        content: [{ type: "text", text: "Cannot help", refusal: true }],
      },
    })
  })

  it("retains buffered OpenAI text when output_item.done is incomplete", async () => {
    const events = await collect(
      openaiStream([
        {
          type: "response.output_text.delta",
          item_id: "message_tail",
          output_index: 0,
          content_index: 0,
          delta: "A partial answer",
        },
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "message",
            id: "message_tail",
            role: "assistant",
            status: "incomplete",
            content: [],
          },
        },
        openaiFinish("max_output_tokens"),
      ]),
      request("openai"),
    )
    expect(events.some((event) => event.type === "output_item")).toBe(false)
    expect(events.at(-1)).toMatchObject({
      type: "response",
      response: { content: [{ type: "text", text: "A partial answer" }] },
    })
  })

  it("merges authoritative and buffered OpenAI content parts independently", async () => {
    const events = await collect(
      openaiStream([
        {
          type: "response.output_text.delta",
          item_id: "message_tail",
          output_index: 0,
          content_index: 0,
          delta: "First fragment",
        },
        {
          type: "response.refusal.delta",
          item_id: "message_tail",
          output_index: 0,
          content_index: 1,
          delta: "Cannot continue",
        },
        openaiFinish("max_output_tokens", [
          {
            type: "message",
            id: "message_tail",
            role: "assistant",
            status: "incomplete",
            content: [
              {
                type: "output_text",
                text: "Authoritative first part",
                annotations: [],
                logprobs: [],
              },
            ],
          },
        ]),
      ]),
      request("openai"),
    )
    expect(events.at(-1)).toMatchObject({
      type: "response",
      response: {
        content: [
          { type: "text", text: "Authoritative first part" },
          { type: "text", text: "Cannot continue" },
        ],
      },
    })
  })

  it("fails an unknown OpenAI incomplete reason as a protocol failure", async () => {
    const events = await collect(
      openaiStream([openaiFinish("unexpected")]),
      request("openai"),
    )
    expect(events.at(-1)).toMatchObject({
      type: "failure",
      failure: { kind: "protocol_error" },
      usage: { inputTokens: 7, outputTokens: 12 },
    })
  })

  it.each([
    ["max_prompt_tokens", "context"],
    ["max_time_limit", "unknown"],
  ] as const)("preserves Grok partial text and an unusable tool tail at %s", async (reason, lengthReason) => {
    const events = await collect(
      openaiStream(
        [
          {
            type: "response.output_text.delta",
            item_id: "message_tail",
            output_index: 0,
            content_index: 0,
            delta: "Partial Grok answer",
          },
          {
            type: "response.output_item.added",
            output_index: 1,
            item: {
              type: "function_call",
              id: "tool_tail",
              call_id: "call_tail",
              name: "write_file",
              arguments: '{"path":"unfinished.txt"',
              status: "in_progress",
            },
          },
          openaiFinish(reason),
        ],
        grokResponsesProfile,
      ),
      request("grok"),
    )
    expect(events.some((event) => event.type === "output_item")).toBe(false)
    expect(events.at(-1)).toMatchObject({
      type: "response",
      response: {
        stopReason: ModelStopReason.Length,
        rawStopReason: reason,
        lengthReason,
        incompleteToolCalls: true,
        content: [{ type: "text", text: "Partial Grok answer" }],
      },
    })
  })

  it.each([
    "max_prompt_tokens",
    "max_time_limit",
  ])("rejects the xAI-specific terminal reason %s for OpenAI", async (reason) => {
    const events = await collect(
      openaiStream([openaiFinish(reason)]),
      request("openai"),
    )
    expect(events.some((event) => event.type === "response")).toBe(false)
    expect(events.at(-1)).toMatchObject({
      type: "failure",
      failure: { kind: "protocol_error" },
      usage: { inputTokens: 7, outputTokens: 12 },
    })
  })
  it.each([
    "anthropic",
    "openai",
  ])("rejects a second %s terminal before considering compaction Length retry", async (provider) => {
    let attempts = 0
    const frames =
      provider === "anthropic"
        ? [
            anthropicStart(),
            ...anthropicFinish("max_tokens"),
            { type: "message_stop" },
          ]
        : [openaiFinish("max_output_tokens"), openaiFinish(undefined)]
    const stream = createModelRequestStream(
      streamWithFetch(provider, async () => {
        attempts += 1
        return new Response(sse(frames), {
          headers: { "content-type": "text/event-stream" },
        })
      }),
      {
        wireApi:
          provider === "anthropic" ? "anthropic_messages" : "openai_responses",
        maxAttempts: 3,
        sleep: async () => {},
      },
    )
    const events = await collect(stream, {
      ...request(provider),
      compaction: "local",
    })
    expect(attempts).toBe(1)
    expect(events).toEqual([
      expect.objectContaining({
        type: "failure",
        failure: expect.objectContaining({
          kind: "protocol_error",
          attempt: 1,
          maxAttempts: 3,
          retryDecision: "fail",
        }),
        usage: expect.objectContaining({ inputTokens: 7, outputTokens: 12 }),
      }),
    ])
  })

  it.each([
    "anthropic",
    "openai",
  ])("retains %s usage and rejects a body error after a terminal event", async (provider) => {
    let attempts = 0
    const frames =
      provider === "anthropic"
        ? [anthropicStart(), ...anthropicFinish("max_tokens")]
        : [openaiFinish("max_output_tokens")]
    const stream = createModelRequestStream(
      streamWithFetch(provider, async () => {
        attempts += 1
        let prefixSent = false
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (prefixSent) {
              controller.error(new Error("Broken response body tail"))
              return
            }
            prefixSent = true
            controller.enqueue(new TextEncoder().encode(sse(frames)))
          },
        })
        return new Response(body, {
          headers: { "content-type": "text/event-stream" },
        })
      }),
      {
        wireApi:
          provider === "anthropic" ? "anthropic_messages" : "openai_responses",
        maxAttempts: 3,
        sleep: async () => {},
      },
    )
    const events = await collect(stream, {
      ...request(provider),
      compaction: "local",
    })
    expect(attempts).toBe(1)
    expect(events).toEqual([
      expect.objectContaining({
        type: "failure",
        failure: expect.objectContaining({
          kind: "protocol_error",
          attempt: 1,
          maxAttempts: 3,
          retryDecision: "fail",
        }),
        usage: expect.objectContaining({ inputTokens: 7, outputTokens: 12 }),
      }),
    ])
  })
})

function request(provider: string): ModelRequest {
  return {
    target: { provider, model: "test-model", instructionProfileId: "test" },
    system: [],
    messages: [],
    tools: [],
    toolWireProtocol: "eager",
    streamOutputItems: true,
  }
}

async function collect(
  stream: StreamFn,
  input: ModelRequest,
): Promise<ModelStreamEvent[]> {
  const events = []
  for await (const event of stream(input)) events.push(event)
  return events
}

type SseFrame = Readonly<{ type: string } & Record<string, unknown>>

function sse(frames: readonly SseFrame[]): string {
  return frames
    .map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`)
    .join("")
}

function anthropicStart() {
  return {
    type: "message_start",
    message: {
      id: "msg_test",
      type: "message",
      role: "assistant",
      content: [],
      model: "claude-test",
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 7, output_tokens: 0 },
    },
  }
}

function anthropicFinish(reason: string | null) {
  return [
    {
      type: "message_delta",
      delta: { stop_reason: reason, stop_sequence: null },
      usage: { output_tokens: 12 },
    },
    { type: "message_stop" },
  ]
}

function anthropicStream(frames: readonly SseFrame[]): StreamFn {
  const client = new Anthropic({
    apiKey: "test",
    maxRetries: 0,
    fetch: async () =>
      new Response(sse(frames), {
        headers: { "content-type": "text/event-stream" },
      }),
  })
  return createAnthropicTestStream({
    apiKey: "test",
    model: "claude-test",
    client,
  })
}

function openaiFinish(
  reason: string | undefined,
  output: readonly unknown[] = [],
) {
  return {
    type: reason === undefined ? "response.completed" : "response.incomplete",
    response: {
      id: "response_test",
      model: "gpt-test",
      status: reason === undefined ? "completed" : "incomplete",
      incomplete_details: reason === undefined ? null : { reason },
      output,
      error: null,
      usage: { input_tokens: 7, output_tokens: 12, total_tokens: 19 },
    },
  }
}

function openaiStream(
  frames: readonly SseFrame[],
  profile?: OpenAIResponsesProfile,
): StreamFn {
  const client = new OpenAI({
    apiKey: "test",
    maxRetries: 0,
    fetch: async () =>
      new Response(sse(frames), {
        headers: { "content-type": "text/event-stream" },
      }),
  })
  return createOpenAIProvider({
    apiKey: "test",
    model: "gpt-test",
    client,
    ...(profile === undefined ? {} : { profile }),
  })
}

function streamWithFetch(
  provider: string,
  fetch: () => Promise<Response>,
): StreamFn {
  if (provider === "anthropic")
    return createAnthropicTestStream({
      apiKey: "test",
      model: "claude-test",
      client: new Anthropic({ apiKey: "test", maxRetries: 0, fetch }),
    })
  return createOpenAIProvider({
    apiKey: "test",
    model: "gpt-test",
    client: new OpenAI({ apiKey: "test", maxRetries: 0, fetch }),
  })
}
