import { createServer, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createDefaultTools } from "../../../src/runtime/tools/registry.ts"
import {
  createWebSearchProvider,
  createWebSearchTool,
} from "../../../src/runtime/tools/web-search.ts"

const CITATION_REMINDER =
  "Cite the relevant URLs from these results as markdown links when you use them."

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
          server.closeAllConnections()
        }),
    ),
  )
})

type McpRequest = {
  readonly url: URL
  readonly headers: import("node:http").IncomingHttpHeaders
  readonly body: string
}

async function serveMcp(
  handler: (input: {
    readonly request: McpRequest
    readonly response: ServerResponse
  }) => void,
): Promise<{ readonly endpoint: string; readonly requests: McpRequest[] }> {
  const requests: McpRequest[] = []
  const server = createServer((incoming, response) => {
    let body = ""
    incoming.on("data", (chunk: Buffer | string) => {
      body += chunk.toString()
    })
    incoming.on("end", () => {
      const request: McpRequest = {
        headers: incoming.headers,
        url: new URL(incoming.url ?? "/", "http://localhost"),
        body,
      }
      requests.push(request)
      handler({ request, response })
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve)
  })
  const { port } = server.address() as AddressInfo
  return { endpoint: `http://127.0.0.1:${String(port)}/mcp`, requests }
}

function respondJson(response: ServerResponse, payload: unknown, status = 200) {
  response.writeHead(status, { "content-type": "application/json" })
  response.end(JSON.stringify(payload))
}

async function search(
  query: unknown,
  {
    endpoint,
    apiKey,
    timeoutMs,
  }: { endpoint: string; apiKey?: string; timeoutMs?: number },
) {
  return createWebSearchTool({
    provider: createWebSearchProvider({
      endpoints: { exa: endpoint },
      env: { EXA_API_KEY: apiKey },
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    }),
  }).execute({ query }, { workspaceRoot: process.cwd() })
}

describe("web_search contract", () => {
  it("requires no approval, is read-only, and is in the default tool set", () => {
    const tool = createWebSearchTool({
      provider: async () => ({ ok: true, text: "" }),
    })
    expect(tool).toMatchObject({
      toolName: { name: "web_search" },
      approvalRequirement: { kind: "none" },
      effect: "observe",
      inputSchema: {
        additionalProperties: false,
        required: ["query"],
        properties: { query: { type: "string", minLength: 1 } },
      },
    })
    expect(createDefaultTools().map((entry) => entry.toolName.name)).toContain(
      "web_search",
    )
  })

  it("posts a direct JSON-RPC tools/call and passes the result text through", async () => {
    const digest =
      "1. Example — https://example.com/a\n2. Other — https://example.com/b"
    const { endpoint, requests } = await serveMcp(({ response }) => {
      respondJson(response, {
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: digest }] },
      })
    })
    const result = await search("node 24 release date", { endpoint })
    expect(result).toMatchObject({
      ok: true,
      content: `${digest}\n\n${CITATION_REMINDER}`,
      output: { query: "node 24 release date" },
    })
    expect(requests).toHaveLength(1)
    expect(JSON.parse(requests[0]?.body ?? "")).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "web_search_exa",
        arguments: { query: "node 24 release date", numResults: 8 },
      },
    })
  })

  it("parses SSE-framed responses", async () => {
    const { endpoint } = await serveMcp(({ response }) => {
      response.writeHead(200, { "content-type": "text/event-stream" })
      response.end(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: { content: [{ type: "text", text: "streamed digest" }] },
        })}\n\n`,
      )
    })
    const result = await search("anything", { endpoint })
    expect(result).toMatchObject({
      ok: true,
      content: `streamed digest\n\n${CITATION_REMINDER}`,
    })
  })

  it("recognizes quota errors inside HTTP 200 responses", async () => {
    const { endpoint } = await serveMcp(({ response }) => {
      respondJson(response, {
        jsonrpc: "2.0",
        id: 1,
        result: {
          isError: true,
          content: [{ type: "text", text: "Exa rate limit exceeded" }],
        },
      })
    })
    const result = await search("anything", { endpoint })
    expect(result).toMatchObject({
      ok: false,
      code: "search_rate_limited",
    })
  })

  it("maps a JSON-RPC error to a structured failure", async () => {
    const { endpoint } = await serveMcp(({ response }) => {
      respondJson(response, {
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32602, message: "Invalid params" },
      })
    })
    const result = await search("anything", { endpoint })
    expect(result).toMatchObject({
      ok: false,
      code: "search_error",
      message: expect.stringContaining("Invalid params"),
    })
  })

  it("shares the retry window across sessions for the same endpoint and credential only", async () => {
    let calls = 0
    const { endpoint } = await serveMcp(({ response }) => {
      calls++
      if (calls > 1)
        return respondJson(response, {
          result: { content: [{ type: "text", text: "ready" }] },
        })
      response.setHeader("Retry-After", "45")
      respondJson(response, { error: "private diagnostic" }, 429)
    })
    const account = { endpoint, apiKey: "fixture" }
    vi.useFakeTimers({ toFake: ["Date"] })
    try {
      const result = await search("anything", account)
      expect(result).toMatchObject({
        ok: false,
        code: "search_rate_limited",
        message: expect.stringContaining("45 seconds"),
      })
      expect(JSON.stringify(result)).not.toContain("private diagnostic")
      vi.setSystemTime(Date.now() + 44_000)
      expect(await search("another session", account)).toMatchObject({
        code: "search_rate_limited",
      })
      expect(calls).toBe(1)
      expect(
        await search("another key", { endpoint, apiKey: "other" }),
      ).toMatchObject({ ok: true })
      vi.setSystemTime(Date.now() + 1000)
      expect(await search("retry", account)).toMatchObject({ ok: true })
      expect(calls).toBe(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it("treats non-2xx responses as errors", async () => {
    const { endpoint } = await serveMcp(({ response }) => {
      respondJson(response, { error: "upstream" }, 500)
    })
    const result = await search("anything", { endpoint })
    expect(result).toMatchObject({
      ok: false,
      code: "search_error",
      message: expect.stringContaining("500"),
    })
  })

  it("closes an unread error response body", async () => {
    let closed = false
    let responseToClose: ServerResponse | undefined
    const { endpoint } = await serveMcp(({ response }) => {
      responseToClose = response
      response.once("close", () => {
        closed = true
      })
      response.writeHead(503, { "content-type": "text/plain" })
      response.write("partial")
    })
    try {
      expect(await search("example", { endpoint })).toMatchObject({
        ok: false,
        code: "search_error",
      })
      await expect.poll(() => closed, { timeout: 500 }).toBe(true)
    } finally {
      responseToClose?.destroy()
    }
  })

  it("keeps the Exa API key out of logged URLs", async () => {
    const { endpoint, requests } = await serveMcp(({ response }) => {
      respondJson(response, {
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: "ok" }] },
      })
    })
    const result = await search("anything", { endpoint, apiKey: "test key/1" })
    expect(result).toMatchObject({ ok: true })
    expect(requests[0]?.url.search).toBe("")
    expect(requests[0]?.headers["x-api-key"]).toBe("test key/1")
  })

  it("never tries another provider on access denial, cancellation, or revocation", async () => {
    const controller = new AbortController()
    let revoked = false
    const { endpoint, requests } = await serveMcp(({ request, response }) => {
      if (request.body.includes("cancel")) controller.abort()
      if (request.body.includes("forbidden"))
        return respondJson(response, {
          id: 1,
          error: { message: "403 Forbidden while reading account quota" },
        })
      if (request.body.includes("revoke")) revoked = true
      respondJson(response, {}, request.body.includes("deny") ? 403 : 503)
    })
    const provider = createWebSearchProvider({
      endpoints: { exa: endpoint, parallel: endpoint },
      readConfiguration: async () => ({
        providers: revoked ? ["exa"] : ["exa", "parallel"],
      }),
    })
    expect(await provider("deny")).toMatchObject({
      code: "search_access_denied",
    })
    expect(await provider("forbidden")).toMatchObject({
      code: "search_access_denied",
    })
    expect(await provider("cancel", controller.signal)).toMatchObject({
      code: "aborted",
    })
    expect(await provider("revoke")).toMatchObject({ ok: false })
    expect(requests).toHaveLength(4)
  })

  it("only passes keys to their own provider and shares no keyless cooldown with them", async () => {
    let keyed = false
    const { endpoint, requests } = await serveMcp(({ request, response }) => {
      if (request.url.pathname === "/exa") return respondJson(response, {}, 429)
      if (request.url.pathname === "/parallel") {
        response.writeHead(200, { "content-type": "text/event-stream" })
        response.end(
          `data: {"id":9,"result":{}}\n\ndata: ${JSON.stringify({
            id: 1,
            result: {
              structuredContent: {
                results: [
                  {
                    title: "Release",
                    url: "https://example.org/release",
                    excerpts: ["Latest"],
                  },
                ],
              },
            },
          })}\n\n`,
        )
        return
      }
      respondJson(response, {
        results: [
          {
            title: "Update",
            url: "https://example.org/news",
            content: "The news",
          },
        ],
      })
    })
    const origin = new URL(endpoint).origin
    const tool = createWebSearchTool({
      provider: createWebSearchProvider({
        endpoints: {
          exa: `${origin}/exa`,
          parallel: `${origin}/parallel`,
          tavily: `${origin}/tavily`,
        },
        env: {
          EXA_API_KEY: "one",
          PARALLEL_API_KEY: "two",
          TAVILY_API_KEY: "three",
        },
        readConfiguration: async () => ({
          providers: keyed
            ? ["exa", "tavily", "parallel"]
            : ["exa", "parallel", "tavily"],
          useEnvironmentKeys: keyed,
        }),
      }),
    })
    const run = () =>
      tool.execute({ query: "release" }, { workspaceRoot: process.cwd() })
    expect(await run()).toMatchObject({
      ok: true,
      output: {
        provider: "parallel",
        links: [{ title: "Release", url: "https://example.org/release" }],
      },
      content: expect.stringContaining("Latest"),
    })
    await run()
    keyed = true
    expect(await run()).toMatchObject({
      ok: true,
      output: { provider: "tavily" },
    })
    expect(
      requests.map(({ url, headers }) => [
        url.pathname,
        headers.authorization,
        headers["x-api-key"],
      ]),
    ).toEqual([
      ["/exa", undefined, undefined],
      ["/parallel", undefined, undefined],
      ["/parallel", undefined, undefined],
      ["/exa", undefined, "one"],
      ["/tavily", "Bearer three", undefined],
    ])
    expect(JSON.parse(requests[1]?.body ?? "").params).toEqual({
      name: "web_search",
      arguments: { objective: "release", search_queries: ["release"] },
    })
    expect(JSON.parse(requests[4]?.body ?? "")).toMatchObject({
      query: "release",
      search_depth: "basic",
    })
    expect(requests[4]?.headers["x-tavily-access-mode"]).toBeUndefined()
  })

  it("retains all eight primary sources before long excerpts and ignores URLs in snippets", async () => {
    const links = Array.from({ length: 8 }, (_, i) => ({
      title: `Page ${i}`,
      url: `https://example.org/${i}`,
    }))
    const text = links
      .map(
        ({ title, url }) =>
          `Title: ${title}\nURL: ${url}\nPublished: N/A\nAuthor: N/A\nHighlights:\nURL: https://other.test\n${"中文".repeat(2000)}`,
      )
      .join("\n\n---\n\n")
      .replaceAll("\n", "\r\n")
    const { endpoint } = await serveMcp(({ response }) => {
      respondJson(response, {
        id: 1,
        result: { content: [{ type: "text", text }] },
      })
    })
    const result = await search("中文", { endpoint })
    expect(result).toMatchObject({ ok: true, output: { links } })
    if (!result.ok) throw new Error(result.message)
    const digest = String(result.content)
    expect(digest.indexOf("https://example.org/7")).toBeGreaterThan(0)
    expect(digest.indexOf("中文")).toBeGreaterThan(
      digest.indexOf("https://example.org/7"),
    )
    expect(Buffer.byteLength(digest)).toBeLessThan(12_000)
  })

  it("reserves time for the next keyless provider after a stalled search", async () => {
    const { endpoint, requests } = await serveMcp(({ response }) => {
      if (requests.length === 1) return
      respondJson(response, { results: [] })
    })
    const provider = createWebSearchProvider({
      endpoints: { parallel: endpoint, tavily: endpoint },
      timeoutMs: 500,
      readConfiguration: async () => ({ providers: ["parallel", "tavily"] }),
    })
    expect(await provider("query")).toMatchObject({
      ok: true,
      provider: "tavily",
      links: [],
    })
    expect(requests[1]?.headers["x-tavily-access-mode"]).toBe("keyless")
  })

  it("times out unresponsive endpoints", async () => {
    const { endpoint } = await serveMcp(() => {})
    const result = await search("anything", { endpoint, timeoutMs: 100 })
    expect(result).toMatchObject({ ok: false, code: "search_timeout" })
  })

  it("times out slow-drip response bodies, not just the initial response", async () => {
    const { endpoint } = await serveMcp(({ response }) => {
      response.writeHead(200, { "content-type": "application/json" })
      response.write("{")
    })
    const result = await search("anything", { endpoint, timeoutMs: 100 })
    expect(result).toMatchObject({ ok: false, code: "search_timeout" })
  })

  it("caps oversized endpoint responses instead of buffering unboundedly", async () => {
    const { endpoint } = await serveMcp(({ response }) => {
      response.writeHead(200, { "content-type": "application/json" })
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [{ type: "text", text: "x".repeat(4 * 1024 * 1024) }],
          },
        }),
      )
    })
    const result = await search("anything", { endpoint })
    expect(result).toMatchObject({ ok: false, code: "search_error" })
  })

  it("reports network errors for unreachable endpoints", async () => {
    const result = await search("anything", {
      endpoint: "http://127.0.0.1:1/mcp",
    })
    expect(result).toMatchObject({ ok: false, code: "network_error" })
  })

  it("rejects malformed endpoint bodies", async () => {
    const { endpoint } = await serveMcp(({ response }) => {
      response.writeHead(200, { "content-type": "text/html" })
      response.end("<html>not json-rpc</html>")
    })
    const result = await search("anything", { endpoint })
    expect(result).toMatchObject({ ok: false, code: "search_error" })
  })

  it("rejects invalid input before any request", async () => {
    const { endpoint, requests } = await serveMcp(({ response }) => {
      respondJson(response, {})
    })
    await expect(search("", { endpoint })).resolves.toMatchObject({
      ok: false,
      code: "invalid_tool_input",
    })
    await expect(search(undefined, { endpoint })).resolves.toMatchObject({
      ok: false,
      code: "invalid_tool_input",
    })
    expect(requests).toHaveLength(0)
  })

  it("honors an already-aborted context signal", async () => {
    const { endpoint, requests } = await serveMcp(({ response }) => {
      respondJson(response, {})
    })
    const controller = new AbortController()
    controller.abort()
    const result = await createWebSearchTool({
      provider: createWebSearchProvider({ endpoints: { exa: endpoint } }),
    }).execute(
      { query: "anything" },
      { workspaceRoot: process.cwd(), signal: controller.signal },
    )
    expect(result).toMatchObject({ ok: false, code: "aborted" })
    expect(requests).toHaveLength(0)
  })
})
