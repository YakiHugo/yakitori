import { expect, it, vi } from "vitest"
import { searchGrokX } from "../../../src/runtime/providers/grok-x-search.ts"
import { createXSearchTool } from "../../../src/runtime/tools/x-search.ts"

const account = { accessToken: "fixture-secret", model: "fixture-model" }
const input = { query: "what changed in the thread?" }
const post = "https://x.com/alice/status/1234"
const call = {
  type: "custom_tool_call",
  name: "x_thread_fetch",
  status: "completed",
}
const message = {
  type: "message",
  role: "assistant",
  content: [
    {
      type: "output_text",
      text: "New release.[[1]](https://x.com/alice/status/1234) https://x.com/forged/status/4321",
      annotations: [
        { type: "url_citation", url: `${post}?s=20` },
        {
          type: "url_citation",
          url: "https://x.com.attacker.test/user/status/89",
        },
        { type: "url_citation", url: "https://x.com/i/user/998" },
      ],
    },
  ],
}

it("sends only the search, uses the bound Grok account and surfaces verified source posts once", async () => {
  const usage = vi.fn()
  const fetchFn = vi.fn<typeof fetch>(async () =>
    Response.json({
      status: "completed",
      output: [call, message],
      citations: [
        "https://x.com/i/status/1234",
        "https://twitter.com/i/status/5678",
        "https://x.com@example.test/user/status/42",
        "http://x.com/i/status/80",
      ],
      usage: {
        input_tokens: 27,
        output_tokens: 9,
        input_tokens_details: { cached_tokens: 12 },
      },
    }),
  )
  const tool = createXSearchTool({
    search: (args, context) =>
      searchGrokX({
        ...account,
        input: args,
        signal: context.signal,
        fetchFn,
        onUsage: usage,
      }),
  })
  const query = "Find updates to https://x.com/alice/status/1234"
  const args = {
    query,
    allowed_x_handles: ["@alice", "bob_2"],
    from_date: "2024-02-29",
    to_date: "2024-03-01",
  }
  const result = await tool.execute(args, {
    workspaceRoot: "/private/workspace",
    threadId: "private-thread",
  })
  expect(fetchFn).toHaveBeenCalledTimes(1)
  const request = fetchFn.mock.calls[0]
  expect(request?.[0]).toBe("https://api.x.ai/v1/responses")
  expect(request?.[1]).toMatchObject({
    method: "POST",
    redirect: "manual",
    headers: { Authorization: "Bearer fixture-secret" },
  })
  expect(JSON.parse(String(request?.[1]?.body))).toEqual({
    model: "fixture-model",
    instructions: expect.any(String),
    input: query,
    max_turns: 2,
    tools: [
      {
        type: "x_search",
        allowed_x_handles: ["alice", "bob_2"],
        from_date: "2024-02-29",
        to_date: "2024-03-01",
      },
    ],
    store: false,
    stream: false,
  })
  expect(usage.mock.calls).toEqual([
    [{ inputTokens: 27, outputTokens: 9, cacheReadInputTokens: 12 }],
  ])
  if (!result.ok) throw new Error(result.message)
  const urls = [post, "https://x.com/i/status/5678"]
  const links = urls.map((url) => ({ url, title: url }))
  expect(result.output).toMatchObject({ query, summary: "New release.", links })
  expect(result.content.match(/https?:\/\/\S+/g)).toEqual(urls)
  const start = tool.describeExecution?.(args)
  if (!start) throw new Error("Missing search activity")
  expect(tool.completeExecution?.(start, result.output, true)).toMatchObject({
    type: "web_search",
    query,
    result: { links },
  })
})

it("rejects invalid filters, extra arguments and pre-cancelled requests before touching the account", async () => {
  const search = vi.fn()
  const tool = createXSearchTool({ search })
  for (const invalid of [
    { query: " " },
    { endpoint: "https://example.test" },
    { allowed_x_handles: ["alice,bob"] },
    { allowed_x_handles: Array.from({ length: 21 }, (_, i) => `x${i}`) },
    { from_date: "2025-02-29" },
    { from_date: "2025-01-01", to_date: "2025-01-01" },
    { to_date: "2025-1-1" },
  ])
    expect(
      await tool.execute({ ...input, ...invalid }, { workspaceRoot: "/" }),
    ).toMatchObject({
      ok: false,
      code: "invalid_tool_input",
    })
  expect(
    await tool.execute(input, {
      workspaceRoot: "/",
      signal: AbortSignal.abort(),
    }),
  ).toMatchObject({
    ok: false,
    code: "aborted",
  })
  expect(search).not.toHaveBeenCalled()
})

it("keeps bounded links and marks a truncated summary without splitting UTF-8", async () => {
  const tool = createXSearchTool({
    search: async () => ({
      ok: true,
      summary: "新".repeat(9_000),
      urls: Array.from(
        { length: 40 },
        (_, i) => `https://x.com/i/status/${i + 1}`,
      ),
    }),
  })
  const result = await tool.execute(input, { workspaceRoot: "/" })
  expect(result.content).toContain("[Summary truncated.]")
  expect(result.content).not.toContain("�")
  expect(result.content).toContain("https://x.com/i/status/20")
  expect(result.content).toContain("[Additional links omitted.]")
  expect(result.content).not.toContain("https://x.com/i/status/21")
})

it.each([
  {
    output: [call, message],
    details: { x_search_calls: 0 },
    expected: { ok: false, code: "search_not_run" },
  },
  {
    output: [message],
    details: {},
    expected: { ok: false, code: "search_not_run" },
  },
  {
    output: [call],
    details: { x_posts_fetched: 0 },
    expected: { ok: true, urls: [], summary: "X search returned no posts." },
  },
  {
    output: [
      call,
      { ...message, content: [{ type: "output_text", text: post }] },
    ],
    details: { x_posts_fetched: 5 },
    expected: { ok: false, code: "search_uncited" },
  },
  {
    output: [
      { type: "x_search_call", id: "xs_42", status: "completed" },
      message,
    ],
    details: { x_search_calls: 1 },
    expected: { ok: true, urls: [post] },
  },
  {
    output: [{ ...call, status: "failed" }, message],
    details: {},
    expected: { ok: false, code: "search_error" },
  },
  {
    output: [
      { ...message, phase: "commentary" },
      { ...call, status: "failed" },
      { ...call, name: "x_keyword_search" },
      message,
    ],
    details: { x_search_calls: 1 },
    expected: { ok: true, summary: "New release.", urls: [post] },
  },
])("distinguishes search evidence from generated prose ($expected)", async ({
  output,
  details,
  expected,
}) => {
  const result = await searchGrokX({
    ...account,
    input,
    fetchFn: async () =>
      Response.json({
        status: "completed",
        output,
        usage: { server_side_tool_usage_details: details },
      }),
  })
  expect(result).toMatchObject(expected)
})

it("awaits the usage write even for an incomplete response and propagates storage errors", async () => {
  const error = new Error("usage store unavailable")
  const onUsage = vi.fn(async () => {
    throw error
  })
  await expect(
    searchGrokX({
      ...account,
      input,
      onUsage,
      fetchFn: async () =>
        Response.json({
          status: "incomplete",
          output: [call, message],
          usage: { input_tokens: 42, output_tokens: 6 },
        }),
    }),
  ).rejects.toBe(error)
  expect(onUsage.mock.calls).toHaveLength(1)
})

it.each([
  301, 401, 403, 429, 503,
])("reports HTTP %s once without body, status text or credentials", async (status) => {
  const fetchFn = vi.fn(
    async () =>
      new Response("private error", {
        status,
        statusText: account.accessToken,
      }),
  )
  const result = await searchGrokX({ ...account, input, fetchFn })
  expect(fetchFn).toHaveBeenCalledTimes(1)
  expect(result).toMatchObject({
    ok: false,
    message: expect.stringContaining(String(status)),
  })
  expect(JSON.stringify(result)).not.toMatch(/private error|fixture-secret/)
})

it("rejects oversized streaming responses and cancels the reader", async () => {
  const cancel = vi.fn()
  const result = await searchGrokX({
    ...account,
    input,
    fetchFn: async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(700_000))
            controller.enqueue(new Uint8Array(700_000))
          },
          cancel,
        }),
      ),
  })
  expect(result).toMatchObject({
    ok: false,
    message: expect.stringContaining("size limit"),
  })
  expect(cancel).toHaveBeenCalledTimes(1)
})

it.each([
  "aborted",
  "search_timeout",
])("propagates %s through body reads", async (code) => {
  const stop = new AbortController()
  const result = await searchGrokX({
    ...account,
    input,
    signal: stop.signal,
    timeoutMs: code === "aborted" ? 10_000 : 10,
    fetchFn: async (_, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.from("{"))
            init?.signal?.addEventListener("abort", () =>
              controller.error(init.signal?.reason),
            )
            if (code === "aborted") stop.abort()
          },
        }),
      ),
  })
  expect(result).toMatchObject({ ok: false, code })
})
