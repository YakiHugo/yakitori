import OpenAI from "openai"
import type { Response } from "openai/resources/responses/responses"
import { describe, expect, it } from "vitest"
import type { ModelAttemptRecord } from "../../src/core/rollout.ts"
import { consumeModelStream } from "../../src/runtime/model-stream-consumer.ts"
import {
  type ModelRequest,
  ModelStopReason,
  type ModelStreamEvent,
} from "../../src/runtime/models/model.ts"
import { createModelRequestStream } from "../../src/runtime/models/model-request.ts"
import {
  createOpenAIProvider,
  fromOpenAIResponse,
  toOpenAIInput,
  toOpenAITools,
} from "../../src/runtime/providers/openai-provider.ts"
import {
  codexResponsesProfile,
  grokResponsesProfile,
} from "../../src/runtime/providers/openai-responses-profiles.ts"
import { withSDKResponse } from "../support/sdk-response.ts"

describe("OpenAI Responses provider", () => {
  it.each([
    ["response.completed", "completed"],
    ["response.incomplete", "incomplete"],
    ["response.failed", "failed"],
    // Provider status may contradict its event type; abort still suppresses it.
    ["response.completed", "cancelled"],
  ] as const)("accounts queued %s/%s usage before cancellation without publishing tools", async (type, status) => {
    const controller = new AbortController()
    const snapshots: unknown[] = []
    const client = withSDKResponse({
      responses: {
        async create() {
          return (async function* () {
            controller.abort()
            yield {
              type,
              response: responseFixture({
                status,
                usage: { input_tokens: 100, output_tokens: 20 },
                output: [
                  {
                    type: "function_call",
                    id: "item",
                    call_id: "call",
                    name: "shell",
                    arguments: "{}",
                    status: "completed",
                  },
                ],
              }),
            }
          })()
        },
      },
    } as unknown as OpenAI)
    const stream = createOpenAIProvider({
      apiKey: "test",
      model: "gpt-test",
      client,
    })
    const events: ModelStreamEvent[] = []
    for await (const event of stream(
      requestFixture({
        streamOutputItems: true,
        signal: controller.signal,
        onUsageSnapshot(usage) {
          snapshots.push(usage)
        },
      }),
    ))
      events.push(event)
    expect(snapshots).toEqual([
      { inputTokens: 100, outputTokens: 20, activeContextTokens: 120 },
    ])
    expect(events).toEqual([
      {
        type: "cancelled",
        usage: { inputTokens: 100, outputTokens: 20, activeContextTokens: 120 },
      },
    ])
  })
  it("keeps terminal usage when its snapshot observer cancels the request", async () => {
    const controller = new AbortController()
    const client = withSDKResponse({
      responses: {
        async create() {
          return (async function* () {
            yield {
              type: "response.completed",
              response: responseFixture({
                usage: { input_tokens: 100, output_tokens: 20 },
                output: [
                  {
                    type: "message",
                    id: "item",
                    role: "assistant",
                    status: "completed",
                    content: [
                      {
                        type: "output_text",
                        text: "Do not publish",
                        annotations: [],
                        logprobs: [],
                      },
                    ],
                  },
                ],
              }),
            }
          })()
        },
      },
    } as unknown as OpenAI)
    const stream = createOpenAIProvider({
      apiKey: "test",
      model: "gpt-test",
      client,
    })
    const events: ModelStreamEvent[] = []
    for await (const event of stream(
      requestFixture({
        signal: controller.signal,
        onUsageSnapshot() {
          controller.abort()
        },
      }),
    ))
      events.push(event)
    expect(events).toEqual([
      {
        type: "cancelled",
        usage: { inputTokens: 100, outputTokens: 20, activeContextTokens: 120 },
      },
    ])
  })
  it("does not overwrite accounted usage from contradictory terminal tail after abort", async () => {
    const controller = new AbortController()
    const snapshots: unknown[] = []
    const client = withSDKResponse({
      responses: {
        async create() {
          return (async function* () {
            yield {
              type: "response.completed",
              response: responseFixture({
                usage: { input_tokens: 100, output_tokens: 20 },
              }),
            }
            controller.abort()
            yield {
              type: "response.failed",
              response: responseFixture({
                status: "failed",
                usage: { input_tokens: 999, output_tokens: 999 },
              }),
            }
          })()
        },
      },
    } as unknown as OpenAI)
    const stream = createOpenAIProvider({
      apiKey: "test",
      model: "gpt-test",
      client,
    })
    const events: ModelStreamEvent[] = []
    for await (const event of stream(
      requestFixture({
        signal: controller.signal,
        onUsageSnapshot(usage) {
          snapshots.push(usage)
        },
      }),
    ))
      events.push(event)
    expect(snapshots).toEqual([
      { inputTokens: 100, outputTokens: 20, activeContextTokens: 120 },
    ])
    expect(events).toEqual([
      {
        type: "cancelled",
        usage: { inputTokens: 100, outputTokens: 20, activeContextTokens: 120 },
      },
    ])
  })

  it.each([
    false,
    true,
  ])("retains terminal usage on cancellation before EOF (transport %s)", async (wrapped) => {
    const controller = new AbortController()
    const client = withSDKResponse({
      responses: {
        async create() {
          return (async function* () {
            yield {
              type: "response.completed",
              response: responseFixture({
                usage: { input_tokens: 100, output_tokens: 20 },
              }),
            }
            controller.abort()
            if (wrapped)
              await new Promise<void>((resolve) => setImmediate(resolve))
          })()
        },
      },
    } as unknown as OpenAI)
    const provider = createOpenAIProvider({
      apiKey: "test",
      model: "gpt-test",
      client,
    })
    const stream = wrapped
      ? createModelRequestStream(provider, { wireApi: "openai_responses" })
      : provider
    const events: ModelStreamEvent[] = []
    for await (const event of stream(
      requestFixture({ signal: controller.signal }),
    ))
      events.push(event)
    expect(events).toEqual([
      {
        type: "cancelled",
        usage: { inputTokens: 100, outputTokens: 20, activeContextTokens: 120 },
      },
    ])
  })

  it.each([
    ["codex", "gpt-6-astra"],
    ["codex", "unknown-model"],
    ["openai", "gpt-6-astra"],
    ["openai", "unknown-model"],
    ["grok", "grok-4.7"],
    ["grok", "unknown-model"],
  ])("sends an explicit output budget only when %s/%s supports it", async (provider, model) => {
    let body: Record<string, unknown> | undefined
    const client = new OpenAI({
      apiKey: "test",
      maxRetries: 0,
      fetch: async (_url, init) => {
        body = JSON.parse(String(init?.body))
        return new globalThis.Response(
          `data: ${JSON.stringify({ type: "response.completed", response: responseFixture({ output: [] }) })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        )
      },
    })
    const stream = createOpenAIProvider({
      ...(provider === "codex" ? { profile: codexResponsesProfile } : {}),
      apiKey: "test",
      model,
      client,
    })
    const events = []
    for await (const event of stream(
      requestFixture({
        target: {
          provider,
          model,
          instructionProfileId: model,
          effort: "medium",
        },
        maxOutputTokens: 1234,
      }),
    ))
      events.push(event)
    expect(body?.model).toBe(model)
    if (provider === "codex")
      expect(body).not.toHaveProperty("max_output_tokens")
    else expect(body?.max_output_tokens).toBe(1234)
    expect(events.at(-1)).toMatchObject({
      type: "response",
      response: { stopReason: ModelStopReason.EndTurn },
    })
  })

  it.each([
    false,
    true,
  ])("preserves streamed tool calls in output order without duplicating terminal output (%s)", async (terminalIncludesItems) => {
    const output: Response["output"] = [
      {
        id: "msg_intro",
        type: "message",
        role: "assistant",
        status: "completed",
        content: [
          {
            type: "output_text",
            text: "I will inspect the file.",
            annotations: [],
            logprobs: [],
          },
        ],
      },
      {
        id: "fc_read",
        type: "function_call",
        call_id: "call_read",
        name: "read_file",
        arguments: '{"path":"sum.mjs"}',
        status: "completed",
      },
    ]
    const client = new OpenAI({
      apiKey: "test",
      maxRetries: 0,
      fetch: async () =>
        new globalThis.Response(
          [
            {
              type: "response.output_item.done",
              output_index: 1,
              item: output[1],
            },
            {
              type: "response.output_item.done",
              output_index: 0,
              item: output[0],
            },
            {
              type: "response.completed",
              response: responseFixture({
                output: terminalIncludesItems ? output : [],
              }),
            },
          ]
            .map((event) => `data: ${JSON.stringify(event)}\n\n`)
            .join(""),
          { headers: { "content-type": "text/event-stream" } },
        ),
    })
    const stream = createOpenAIProvider({
      apiKey: "test",
      model: "gpt-6-astra",
      client,
    })
    const events = []
    for await (const event of stream(
      requestFixture({ streamOutputItems: true }),
    ))
      events.push(event)
    expect(events.slice(0, 2)).toMatchObject([
      {
        type: "output_item",
        itemId: "msg_intro",
        content: [{ type: "text", text: "I will inspect the file." }],
      },
      {
        type: "output_item",
        itemId: "fc_read",
        content: [
          {
            type: "tool_call",
            id: "call_read",
            name: "read_file",
            input: { path: "sum.mjs" },
          },
        ],
      },
    ])
    expect(events.at(-1)).toMatchObject({
      type: "response",
      response: {
        stopReason: ModelStopReason.ToolUse,
        content: [
          { type: "text", text: "I will inspect the file." },
          {
            type: "tool_call",
            id: "call_read",
            name: "read_file",
            input: { path: "sum.mjs" },
          },
        ],
      },
    })
  })

  it("sends the native compaction control and collects its streamed item before completion", async () => {
    const client = new OpenAI({
      apiKey: "test",
      maxRetries: 0,
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body))
        expect(body.input.at(-1)).toEqual({ type: "compaction_trigger" })
        expect(body.tools).toEqual([])
        const events = [
          {
            type: "response.output_item.done",
            item: {
              type: "compaction",
              id: "cmp_stream",
              encrypted_content: "ciphertext",
              internal_chat_message_metadata_passthrough: { backend: "value" },
            },
          },
          {
            type: "response.completed",
            response: responseFixture({ output: [] }),
          },
        ]
        return new globalThis.Response(
          events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
          { headers: { "content-type": "text/event-stream" } },
        )
      },
    })
    const stream = createOpenAIProvider({
      profile: codexResponsesProfile,
      apiKey: "test",
      model: "gpt-test",
      client,
    })
    const events = []
    for await (const event of stream(
      requestFixture({
        compaction: "provider",
        target: {
          provider: "codex",
          model: "gpt-request",
          instructionProfileId: "codex",
        },
        continuationScope: "account_one",
      }),
    ))
      events.push(event)
    expect(events).toMatchObject([
      {
        type: "response",
        response: {
          providerResponseId: "response_1",
          content: [],
          checkpoint: {
            mode: "opaque",
            owner: {
              provider: "codex",
              model: "gpt-request",
              wireApi: "openai_responses",
              scope: "account_one",
            },
          },
        },
      },
    ])
    const terminal = events.at(-1)
    if (
      terminal?.type !== "response" ||
      terminal.response.checkpoint === undefined
    )
      throw new Error("missing completed response")
    const history = [terminal.response.checkpoint]
    const replay = (provider: string, scope: string) =>
      toOpenAIInput(history, true, provider, scope, new Map(), "gpt-request")
    expect(replay("codex", "account_one")).toEqual([
      {
        type: "compaction",
        id: "cmp_stream",
        encrypted_content: "ciphertext",
        internal_chat_message_metadata_passthrough: { backend: "value" },
      },
    ])
    expect(() => replay("grok", "account_one")).toThrow(
      "another provider, model, API or account",
    )
    expect(() => replay("codex", "account_two")).toThrow(
      "another provider, model, API or account",
    )
  })
  it("preserves authoritative weighted rollout units from the provider", () => {
    const response = responseFixture({
      usage: { input_tokens: 10, output_tokens: 4 },
    })
    if (response.usage === undefined) throw new Error("missing usage fixture")
    Object.assign(response.usage, { codex_rollout_budget_units: 2.5 })
    expect(fromOpenAIResponse(response).usage?.rolloutBudgetUnits).toBe(2.5)
    Object.assign(response.usage, { codex_rollout_budget_units: null })
    expect(
      fromOpenAIResponse(response).usage?.rolloutBudgetUnits,
    ).toBeUndefined()
    Object.assign(response.usage, { codex_rollout_budget_units: "NaN" })
    expect(() => fromOpenAIResponse(response)).toThrow(
      "must be finite and non-negative",
    )
  })

  it("round-trips client tool search as protocol items and loads the matched definition", () => {
    const searchCall = fromOpenAIResponse(
      responseFixture({
        output: [
          {
            type: "tool_search_call",
            id: "item_search_1",
            call_id: "search_1",
            execution: "client",
            status: "completed",
            arguments: { query: "calendar events", limit: 5 },
          },
        ] as Response["output"],
      }),
    )
    expect(searchCall).toMatchObject({
      stopReason: ModelStopReason.ToolUse,
      content: [
        {
          type: "tool_call",
          id: "search_1",
          name: "tool_search",
          input: { query: "calendar events", limit: 5 },
          toolKind: "tool_search",
        },
      ],
    })

    const deferred = {
      name: "calendar__search_events",
      description: "Search calendar events",
      inputSchema: {
        type: "object" as const,
        properties: { query: { type: "string" } },
      },
      deferLoading: true,
    }
    expect(
      toOpenAITools([
        {
          name: "tool_search",
          description: "Find tools",
          inputSchema: { type: "object" },
          kind: "tool_search",
        },
        deferred,
      ]),
    ).toEqual([
      {
        type: "tool_search",
        execution: "client",
        description: "Find tools",
        parameters: { type: "object" },
      },
    ])
    expect(
      toOpenAIInput([
        { role: "assistant", content: searchCall.content },
        {
          role: "tool",
          toolCallId: "search_1",
          content: [
            { type: "text", text: JSON.stringify({ tools: [deferred] }) },
          ],
          toolSearch: { tools: [deferred] },
        },
      ]),
    ).toEqual([
      {
        type: "tool_search_call",
        call_id: "search_1",
        execution: "client",
        status: "completed",
        arguments: { query: "calendar events", limit: 5 },
      },
      {
        type: "tool_search_output",
        call_id: "search_1",
        execution: "client",
        status: "completed",
        tools: [
          {
            type: "function",
            name: "calendar__search_events",
            description: "Search calendar events",
            parameters: {
              type: "object",
              properties: { query: { type: "string" } },
            },
            strict: false,
            defer_loading: true,
          },
        ],
      },
    ])
  })

  it("round-trips custom freeform tools and their outputs", () => {
    const grammar = {
      type: "grammar" as const,
      syntax: "lark" as const,
      definition: 'start: "patch"',
    }
    expect(
      toOpenAITools([
        {
          name: "apply_patch",
          description: "Apply a patch",
          kind: "custom",
          inputFormat: grammar,
          inputSchema: { type: "object" },
        },
      ]),
    ).toEqual([
      {
        type: "custom",
        name: "apply_patch",
        description: "Apply a patch",
        format: grammar,
      },
    ])
    expect(
      toOpenAIInput([
        {
          role: "assistant",
          content: [
            {
              type: "tool_call",
              id: "patch_1",
              name: "apply_patch",
              input: "*** Begin Patch",
              toolKind: "custom",
              customInputFallbackKey: "patch",
            },
          ],
        },
        {
          role: "tool",
          toolCallId: "patch_1",
          content: [{ type: "text", text: "Done" }],
        },
      ]),
    ).toEqual([
      {
        type: "custom_tool_call",
        call_id: "patch_1",
        name: "apply_patch",
        input: "*** Begin Patch",
      },
      {
        type: "custom_tool_call_output",
        call_id: "patch_1",
        output: "Done",
      },
    ])

    expect(
      fromOpenAIResponse(
        responseFixture({
          output: [
            {
              type: "custom_tool_call",
              id: "item_patch_1",
              call_id: "patch_1",
              name: "apply_patch",
              input: "*** Begin Patch",
            },
          ],
        }),
        new Map([["apply_patch", "patch"]]),
      ).content,
    ).toEqual([
      {
        type: "tool_call",
        id: "patch_1",
        name: "apply_patch",
        input: "*** Begin Patch",
        toolKind: "custom",
        customInputFallbackKey: "patch",
      },
    ])
  })

  it("parses custom calls with the exact definition loaded by tool search", async () => {
    const historical = {
      name: "demo__evaluate",
      description: "Evaluate code",
      inputSchema: {
        type: "object" as const,
        properties: { code: { type: "string" } },
        required: ["code"],
      },
      kind: "custom" as const,
      inputFormat: {
        type: "grammar" as const,
        syntax: "lark" as const,
        definition: "start: /.+/",
      },
      customInputFallbackKey: "code",
      deferLoading: true,
    }
    const current = {
      ...historical,
      inputSchema: {
        type: "object" as const,
        properties: { script: { type: "string" } },
        required: ["script"],
      },
      customInputFallbackKey: "script",
    }
    const toolSearch = {
      name: "tool_search",
      description: "Find tools",
      inputSchema: { type: "object" as const },
      kind: "tool_search" as const,
    }
    const unrelated = {
      name: "calendar__list_events",
      description: "List events",
      inputSchema: { type: "object" as const },
      deferLoading: true,
    }
    const messages: ModelRequest["messages"] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool_call",
            id: "search_1",
            name: "tool_search",
            input: { query: "evaluate" },
            toolKind: "tool_search",
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "search_1",
        content: [
          { type: "text", text: JSON.stringify({ tools: [historical] }) },
        ],
        toolSearch: { tools: [historical] },
      },
    ]
    const call = {
      type: "custom_tool_call" as const,
      id: "item_eval_1",
      call_id: "eval_1",
      name: "demo__evaluate",
      input: "1 + 1",
    }

    for (const tools of [
      [toolSearch, unrelated],
      [toolSearch, current],
    ]) {
      const client = withSDKResponse({
        responses: {
          async create() {
            return (async function* () {
              yield {
                type: "response.completed",
                response: responseFixture({ output: [call] }),
              }
            })()
          },
        },
      } as unknown as OpenAI)
      const stream = createOpenAIProvider({
        apiKey: "test",
        model: "gpt-test",
        client,
      })
      const events = []
      for await (const event of stream(
        requestFixture({
          tools,
          messages,
          toolWireProtocol: "openai_deferred",
        }),
      )) {
        events.push(event)
      }

      expect(events).toEqual([
        {
          type: "response",
          response: expect.objectContaining({
            content: [
              expect.objectContaining({
                type: "tool_call",
                name: "demo__evaluate",
                toolKind: "custom",
                customInputFallbackKey: "code",
              }),
            ],
          }),
        },
      ])
    }
  })

  it("restores durable reasoning items for a tool continuation", () => {
    expect(
      toOpenAIInput([
        {
          role: "assistant",
          content: [
            {
              type: "reasoning",
              text: "Inspect the repository first.",
              providerMetadata: {
                openai: {
                  id: "reasoning_1",
                  encryptedContent: "encrypted_1",
                  status: "completed",
                },
              },
            },
            {
              type: "tool_call",
              id: "call_1",
              name: "read_file",
              input: { path: "README.md" },
            },
          ],
        },
      ]),
    ).toEqual([
      {
        type: "reasoning",
        id: "reasoning_1",
        summary: [
          { type: "summary_text", text: "Inspect the repository first." },
        ],
        encrypted_content: "encrypted_1",
        status: "completed",
      },
      {
        type: "function_call",
        call_id: "call_1",
        name: "read_file",
        arguments: '{"path":"README.md"}',
      },
    ])
  })

  it.each([
    { owner: "provider identity", provider: "codex" },
    { owner: "backend scope", provider: "openai", scope: "account-a" },
  ])("does not replay reasoning owned by a different $owner", ({
    provider,
    scope,
  }) => {
    expect(
      toOpenAIInput(
        [
          {
            role: "assistant",
            content: [
              {
                type: "reasoning",
                text: "Private continuation state.",
                providerMetadata: {
                  openai: {
                    provider,
                    ...(scope === undefined ? {} : { scope }),
                    id: "reasoning_1",
                    encryptedContent: "encrypted_1",
                  },
                },
              },
              { type: "text", text: "Visible answer." },
            ],
          },
        ],
        true,
        "openai",
        scope === undefined ? undefined : "account-b",
      ),
    ).toEqual([{ role: "assistant", content: "Visible answer." }])
  })

  it("uses xAI context details for active context size", () => {
    const response = responseFixture({
      usage: {
        input_tokens: 40,
        output_tokens: 8,
        total_tokens: 48,
        context_details: { input_tokens: 30, output_tokens: 6 },
      } as never,
    })

    expect(
      fromOpenAIResponse(
        response,
        new Map(),
        "account_xai",
        undefined,
        response.model,
        undefined,
        grokResponsesProfile,
      ).usage,
    ).toMatchObject({ activeContextTokens: 36 })
  })

  it("maps public reasoning summaries with continuation metadata", () => {
    expect(
      fromOpenAIResponse(
        responseFixture({
          output: [
            {
              type: "reasoning",
              id: "reasoning_1",
              summary: [
                { type: "summary_text", text: "Inspect the repository." },
              ],
              encrypted_content: "encrypted_1",
              status: "completed",
            },
            {
              type: "message",
              id: "message_1",
              role: "assistant",
              status: "completed",
              content: [
                { type: "output_text", text: "Done.", annotations: [] },
              ],
            },
          ],
        }),
      ).content,
    ).toEqual([
      {
        type: "reasoning",
        text: "Inspect the repository.",
        format: "summary",
        providerMetadata: {
          openai: {
            provider: "openai",
            id: "reasoning_1",
            encryptedContent: "encrypted_1",
            status: "completed",
          },
        },
      },
      { type: "text", text: "Done." },
    ])
  })

  it("selects native deferred loading only for official request targets", async () => {
    const deferred = {
      name: "calendar__search_events",
      description: "Search calendar events",
      inputSchema: { type: "object" as const },
      deferLoading: true,
    }
    const toolSearch = {
      name: "tool_search",
      description: "Find tools",
      inputSchema: { type: "object" as const },
      kind: "tool_search" as const,
    }
    const tools: ModelRequest["tools"] = [toolSearch, deferred]
    const useTool = {
      name: "use_tool",
      description: "Invoke a deferred tool",
      inputSchema: { type: "object" as const },
    }
    const messages: ModelRequest["messages"] = [
      {
        role: "assistant",
        content: [
          {
            type: "tool_call",
            id: "search_1",
            name: "tool_search",
            input: { query: "calendar" },
            toolKind: "tool_search",
          },
        ],
      },
      {
        role: "tool",
        toolCallId: "search_1",
        content: [
          { type: "text", text: JSON.stringify({ tools: [deferred] }) },
        ],
        toolSearch: { tools: [deferred] },
      },
    ]
    const capture = async (
      provider: string,
      toolWireProtocol: ModelRequest["toolWireProtocol"],
      requestTools: ModelRequest["tools"] = tools,
    ) => {
      let body: Record<string, unknown> | undefined
      const client = withSDKResponse({
        responses: {
          async create(input: Record<string, unknown>) {
            body = input
            return (async function* () {
              yield {
                type: "response.completed",
                response: responseFixture(),
              }
            })()
          },
        },
      } as unknown as OpenAI)
      const stream = createOpenAIProvider({
        apiKey: "test",
        model: "gpt-test",
        client,
      })
      for await (const _event of stream(
        requestFixture({
          target: {
            provider,
            model: "gpt-test",
            instructionProfileId: "codex",
          },
          tools: requestTools,
          messages,
          toolWireProtocol,
        }),
      )) {
        void _event
      }
      return body
    }

    const official = await capture("openai", "openai_deferred")
    expect(official?.tools).toEqual([
      {
        type: "tool_search",
        execution: "client",
        description: "Find tools",
        parameters: { type: "object" },
      },
    ])
    expect(official?.input).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "tool_search_call" }),
        expect.objectContaining({ type: "tool_search_output" }),
      ]),
    )

    const compatible = await capture("xai", "meta_dispatch", [
      toolSearch,
      useTool,
    ])
    expect(compatible?.tools).toEqual([
      expect.objectContaining({ type: "function", name: "tool_search" }),
      expect.objectContaining({ type: "function", name: "use_tool" }),
    ])
    expect(compatible?.input).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "function_call", name: "tool_search" }),
        expect.objectContaining({ type: "function_call_output" }),
      ]),
    )
  })

  it("streams public reasoning summary deltas", async () => {
    const client = withSDKResponse({
      responses: {
        async create() {
          return (async function* () {
            yield {
              type: "response.reasoning_summary_text.delta",
              delta: "Inspect",
            }
            yield {
              type: "response.reasoning_summary_text.delta",
              delta: " files",
            }
            yield {
              type: "response.completed",
              response: responseFixture({ output: [] }),
            }
          })()
        },
      },
    } as unknown as OpenAI)
    const stream = createOpenAIProvider({
      apiKey: "test",
      model: "gpt-default",
      client,
    })

    const events = []
    for await (const event of stream(requestFixture())) events.push(event)

    expect(events).toEqual([
      { type: "reasoning_delta", text: "Inspect", format: "summary" },
      { type: "reasoning_delta", text: " files", format: "summary" },
      expect.objectContaining({ type: "response" }),
    ])
  })

  it.each([
    {
      model: "gpt-request",
      pinned: "high",
      policy: undefined,
      expected: "high",
    },
    {
      model: "gpt-6-sol",
      pinned: undefined,
      policy: { efforts: ["low", "high"], defaultEffort: "high" },
      expected: "high",
    },
    {
      model: "gpt-6-sol",
      pinned: undefined,
      policy: { efforts: [] },
      expected: undefined,
    },
  ])("uses the resolved reasoning policy on the wire for $model/$expected", async ({
    model,
    pinned,
    policy,
    expected,
  }) => {
    let body: unknown
    const client = withSDKResponse({
      responses: {
        async create(input: unknown) {
          body = input
          return (async function* () {
            yield {
              type: "response.completed",
              response: responseFixture({ output: [] }),
            }
          })()
        },
      },
    } as unknown as OpenAI)
    const stream = createOpenAIProvider({
      apiKey: "test",
      model: "gpt-default",
      client,
    })

    for await (const _event of stream(
      requestFixture({
        target: {
          provider: "openai",
          model,
          instructionProfileId: "codex",
          ...(pinned === undefined ? {} : { effort: pinned }),
        },
        ...(policy === undefined ? {} : { reasoning: policy }),
      }),
    )) {
      // Drain the stream.
    }

    expect(body).toMatchObject({ model })
    if (expected === undefined)
      expect(body).not.toHaveProperty("reasoning.effort")
    else expect(body).toMatchObject({ reasoning: { effort: expected } })
  })

  it("keeps the requested priority tier distinct from the returned tier across retries", async () => {
    const bodies: unknown[] = []
    const attempts: ModelAttemptRecord[] = []
    const stream = createOpenAIProvider({
      apiKey: "test",
      model: "gpt-default",
      baseURL: "http://127.0.0.1:1",
      async fetch(_url, init) {
        bodies.push(JSON.parse(String(init?.body)))
        if (bodies.length === 1)
          return Response.json({ error: { message: "busy" } }, { status: 503 })
        const event = {
          type: "response.completed",
          response: { ...responseFixture(), service_tier: "default" },
        }
        return new Response(`data: ${JSON.stringify(event)}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        })
      },
    })
    await consumeModelStream({
      wireApi: "openai_responses",
      stream: createModelRequestStream(stream, {
        wireApi: "openai_responses",
        maxAttempts: 2,
        sleep: async () => {},
      }),
      request: requestFixture({
        target: {
          provider: "codex",
          model: "gpt-5.6-sol",
          instructionProfileId: "codex",
          effort: "high",
          speed: "fast",
        },
      }),
      async recordModelAttempt(attempt) {
        attempts.push(attempt)
      },
      onOperationalFailure: undefined,
      onUsage() {},
      setStreamCleanup() {},
    })
    const expectedBody = {
      model: "gpt-5.6-sol",
      reasoning: { effort: "high" },
      service_tier: "priority",
    }
    expect(bodies).toMatchObject([expectedBody, expectedBody])
    expect(attempts).toMatchObject([
      {
        outcome: "retry",
        timing: {
          requestedServiceTier: "priority",
          retryDelayMs: expect.any(Number),
        },
      },
      {
        outcome: "completed",
        timing: {
          requestedServiceTier: "priority",
          responseServiceTier: "default",
          retryWaitMs: expect.any(Number),
          headersMs: expect.any(Number),
          firstEventMs: expect.any(Number),
          terminalMs: expect.any(Number),
        },
      },
    ])
    expect(attempts[0]?.timing).not.toHaveProperty("responseServiceTier")
    expect(attempts[1]?.timing).not.toHaveProperty("retryDelayMs")
  })

  it("requests automatic reasoning summaries without pinning effort", async () => {
    let body: unknown
    const client = withSDKResponse({
      responses: {
        async create(input: unknown) {
          body = input
          return (async function* () {
            yield {
              type: "response.completed",
              response: responseFixture({ output: [] }),
            }
          })()
        },
      },
    } as unknown as OpenAI)
    const stream = createOpenAIProvider({
      apiKey: "test",
      model: "gpt-default",
      client,
    })

    for await (const _event of stream(requestFixture())) {
      // Drain the stream.
    }

    expect(body).toMatchObject({ reasoning: { summary: "auto" } })
  })
})

describe("OpenAI provider error classification", () => {
  it("lets HTTP status override a transient-looking body code", async () => {
    const error = new OpenAI.APIError(
      400,
      { code: "server_error" },
      "bad request",
      new Headers(),
    )

    expect(await collectWithThrowingClient(error)).toEqual([
      expect.objectContaining({
        type: "failure",
        failure: expect.objectContaining({
          kind: "invalid_request",
          status: 400,
          providerCode: "server_error",
        }),
      }),
    ])
  })

  it("preserves request IDs and an explicit retry veto", async () => {
    const error = new OpenAI.APIError(
      503,
      undefined,
      undefined,
      new Headers({
        "x-request-id": "request_123",
        "x-should-retry": "FALSE",
      }),
    )

    expect(await collectWithThrowingClient(error)).toEqual([
      expect.objectContaining({
        type: "failure",
        failure: expect.objectContaining({
          providerRequestId: "request_123",
          serverShouldRetry: false,
        }),
      }),
    ])
  })

  it("treats Grok Cloudflare origin TLS failures as terminal", async () => {
    const error = new OpenAI.APIError(525, undefined, undefined, new Headers())
    const client = withSDKResponse({
      responses: { create: async () => Promise.reject(error) },
    } as unknown as OpenAI)
    const stream = createOpenAIProvider({
      apiKey: "test",
      profile: grokResponsesProfile,
      model: "grok-test",
      client,
    })
    const events: ModelStreamEvent[] = []
    for await (const event of stream(
      requestFixture({
        target: {
          provider: "account_xai",
          model: "grok-test",
          instructionProfileId: "default",
        },
      }),
    )) {
      events.push(event)
    }

    expect(events).toEqual([
      expect.objectContaining({
        type: "failure",
        failure: expect.objectContaining({
          kind: "server_error",
          status: 525,
          serverShouldRetry: false,
        }),
      }),
    ])
  })

  it("classifies a failed response with a transient code", async () => {
    const events = await collectWithTerminalResponse(
      responseFixture({
        status: "failed",
        error: { code: "server_error", message: "upstream overloaded" },
      }),
    )

    expect(events).toEqual([
      {
        type: "failure",
        failure: {
          kind: "server_error",
          stage: "model_event",
          provider: "openai",
          wireApi: "openai_responses",
          providerCode: "server_error",
          providerResponseId: "response_1",
          message:
            "The model provider encountered a temporary server error. (server_error) upstream overloaded",
          details: { providerMessage: "upstream overloaded" },
        },
      },
    ])
  })

  it("classifies a failed response with a non-transient code", async () => {
    const events = await collectWithTerminalResponse(
      responseFixture({
        status: "failed",
        error: { code: "invalid_prompt", message: "bad prompt" },
      }),
    )

    expect(events).toEqual([
      {
        type: "failure",
        failure: {
          kind: "provider_error",
          stage: "model_event",
          provider: "openai",
          wireApi: "openai_responses",
          providerCode: "invalid_prompt",
          providerResponseId: "response_1",
          message: "OpenAI request failed. (invalid_prompt) bad prompt",
          details: { providerMessage: "bad prompt" },
        },
      },
    ])
  })

  it("preserves refusal text as a content-filter result", () => {
    expect(
      fromOpenAIResponse(
        responseFixture({
          output: [
            {
              type: "message",
              id: "message_1",
              role: "assistant",
              status: "completed",
              content: [{ type: "refusal", refusal: "cannot help" }],
            },
          ],
        }),
      ),
    ).toMatchObject({
      stopReason: ModelStopReason.ContentFilter,
      rawStopReason: "refusal",
      content: [{ type: "text", text: "cannot help" }],
    })
  })

  it("marks a stream error event with a transient code as retryable", async () => {
    const client = withSDKResponse({
      responses: {
        async create() {
          return (async function* () {
            yield {
              type: "error",
              code: "server_error",
              message: "stream failed",
              param: null,
              sequence_number: 1,
            }
          })()
        },
      },
    } as unknown as OpenAI)
    const stream = createOpenAIProvider({
      apiKey: "test",
      model: "gpt-test",
      client,
    })

    const events: ModelStreamEvent[] = []
    for await (const event of stream(requestFixture())) events.push(event)

    expect(events).toEqual([
      {
        type: "failure",
        failure: {
          kind: "server_error",
          stage: "model_event",
          provider: "openai",
          wireApi: "openai_responses",
          providerCode: "server_error",
          message:
            "The model provider encountered a temporary server error. (server_error) stream failed",
          details: { providerMessage: "stream failed" },
        },
      },
    ])
  })

  it("normalizes an undici terminated error from the response body", async () => {
    const socket = Object.assign(new Error("other side closed"), {
      code: "UND_ERR_SOCKET",
    })
    const error = new TypeError("terminated", { cause: socket })
    const client = withSDKResponse({
      responses: {
        async create() {
          return {
            [Symbol.asyncIterator]() {
              return { next: () => Promise.reject(error) }
            },
          }
        },
      },
    } as unknown as OpenAI)
    const stream = createOpenAIProvider({
      apiKey: "test",
      model: "gpt-test",
      client,
    })

    const events: ModelStreamEvent[] = []
    for await (const event of stream(requestFixture())) events.push(event)

    expect(events).toEqual([
      {
        type: "failure",
        failure: {
          kind: "stream_disconnected",
          stage: "response_body",
          provider: "openai",
          wireApi: "openai_responses",
          message: "The model response stream disconnected before completion.",
          details: { causeCode: "UND_ERR_SOCKET" },
        },
        cause: error,
      },
    ])
  })
})

async function collectWithThrowingClient(
  error: unknown,
): Promise<ModelStreamEvent[]> {
  const client = withSDKResponse({
    responses: {
      async create() {
        throw error
      },
    },
  } as unknown as OpenAI)
  const stream = createOpenAIProvider({
    apiKey: "test",
    model: "gpt-test",
    client,
  })

  const events: ModelStreamEvent[] = []
  for await (const event of stream(requestFixture())) events.push(event)
  return events
}

async function collectWithTerminalResponse(
  response: Response,
): Promise<ModelStreamEvent[]> {
  const client = withSDKResponse({
    responses: {
      async create() {
        return (async function* () {
          yield { type: `response.${response.status}`, response }
        })()
      },
    },
  } as unknown as OpenAI)
  const stream = createOpenAIProvider({
    apiKey: "test",
    model: "gpt-test",
    client,
  })
  const events: ModelStreamEvent[] = []
  for await (const event of stream(requestFixture())) events.push(event)
  return events
}

function requestFixture(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    target: {
      provider: "openai",
      model: "gpt-request",
      instructionProfileId: "codex",
    },
    system: [{ id: "base", revision: "base-1", text: "Be helpful." }],
    messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
    tools: [],
    toolWireProtocol: "openai_deferred",
    ...overrides,
  }
}

function responseFixture(
  overrides: {
    readonly status?: Response["status"]
    readonly output?: Response["output"]
    readonly incomplete_details?: Response["incomplete_details"]
    readonly error?: Response["error"]
    readonly usage?: {
      readonly input_tokens: number
      readonly output_tokens: number
    }
  } = {},
): Response {
  return {
    id: "response_1",
    status: overrides.status ?? "completed",
    output: overrides.output ?? [],
    incomplete_details: overrides.incomplete_details ?? null,
    usage:
      overrides.usage === undefined
        ? undefined
        : {
            ...overrides.usage,
            total_tokens:
              overrides.usage.input_tokens + overrides.usage.output_tokens,
            input_tokens_details: {
              cached_tokens: 0,
              cache_write_tokens: 0,
            },
            output_tokens_details: { reasoning_tokens: 0 },
          },
    error: overrides.error ?? null,
  } as unknown as Response
}
