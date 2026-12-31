import { createHash } from "node:crypto"
import type { WebSearchProviderId } from "../../protocol/configuration.ts"
import {
  formatSearchResults,
  NUM_RESULTS,
  parseExaResults,
  SEARCH_WINDOW_MS,
  type SearchResult,
  type WebSearchOutcome,
} from "./web-search-results.ts"

type ApiId = Exclude<WebSearchProviderId, "claude">
const endpoints = {
  exa: "https://mcp.exa.ai/mcp",
  parallel: "https://search.parallel.ai/mcp",
  tavily: "https://api.tavily.com/search",
}
const keyNames = {
  exa: "EXA_API_KEY",
  parallel: "PARALLEL_API_KEY",
  tavily: "TAVILY_API_KEY",
}
export type WebSearchHttpOptions = Readonly<{
  endpoints?: Partial<Record<ApiId, string>>
  env?: NodeJS.ProcessEnv
}>

// Shared between sessions and nested calls, isolated by service and credential.
const retryAtByAccount = new Map<string, number>()
const MAX_RESPONSE_BYTES = 1_048_576

export async function searchWebApi(
  id: ApiId,
  query: string,
  signal: AbortSignal,
  useKeys: boolean,
  options: WebSearchHttpOptions,
): Promise<WebSearchOutcome> {
  const url = options.endpoints?.[id] ?? endpoints[id]
  const key = useKeys
    ? (options.env ?? process.env)[keyNames[id]]?.trim()
    : undefined
  const account = createHash("sha256")
    .update(`${id}\0${url}\0${key ?? ""}`)
    .digest("hex")
  const retryAt = retryAtByAccount.get(account)
  if (retryAt && retryAt > Date.now()) return rateLimited(retryAt)
  const headers = new Headers({
    "content-type": "application/json",
    accept:
      id === "tavily"
        ? "application/json"
        : "application/json, text/event-stream",
    "user-agent": "yakitori web_search",
  })
  if (key) {
    if (/[^\x20-\x7e]/.test(key))
      return {
        ok: false,
        code: "search_access_denied",
        message: `Invalid characters in ${keyNames[id]}.`,
      }
    if (id === "exa") headers.set("x-api-key", key)
    else headers.set("authorization", `Bearer ${key}`)
  } else if (id === "tavily") {
    headers.set("x-tavily-access-mode", "keyless")
  }
  const body =
    id === "tavily"
      ? { query, search_depth: "basic", max_results: NUM_RESULTS }
      : {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params:
            id === "exa"
              ? {
                  name: "web_search_exa",
                  arguments: { query, numResults: NUM_RESULTS },
                }
              : {
                  name: "web_search",
                  arguments: { objective: query, search_queries: [query] },
                },
        }
  let response: Response
  let text: string | undefined
  try {
    response = await fetch(url, {
      method: "POST",
      redirect: "manual",
      signal,
      headers,
      body: JSON.stringify(body),
    })
    if (response.ok) text = await readBody(response)
    else await response.body?.cancel()
  } catch {
    // Transport errors can echo credential-bearing headers. The caller
    // distinguishes caller cancellation and the per-attempt deadline.
    return {
      ok: false,
      code: "network_error",
      message: "Could not reach the search service.",
    }
  }
  const { status } = response
  if (status === 401 || status === 403)
    return {
      ok: false,
      code: "search_access_denied",
      message: `Access denied (HTTP ${status}). Check your search credentials.`,
    }
  if (status === 429 || status === 402 || (id === "tavily" && status === 432))
    return cooldown(account, response.headers)
  if (!response.ok)
    return {
      ok: false,
      code: "search_error",
      message: `Search service responded HTTP ${status}.`,
      terminal: status < 500 && status !== 408,
    }
  if (text === undefined) return invalidResponse()
  if (id === "tavily") {
    const payload = parseJson(text)
    return structuredResults(isRecord(payload) ? payload.results : undefined)
  }
  const payload = mcpReply(text)
  if (!payload) return invalidResponse()
  if (isRecord(payload.error)) {
    if (payload.error.code === -32602)
      return {
        ok: false,
        code: "search_error",
        message: "Invalid params for search.",
        terminal: true,
      }
    return mcpFailure(String(payload.error.message), account, response.headers)
  }
  const result = payload.result
  if (!isRecord(result)) return invalidResponse()
  const digest = Array.isArray(result.content)
    ? result.content
        .flatMap((part) =>
          isRecord(part) && typeof part.text === "string" ? [part.text] : [],
        )
        .join("\n\n")
        .trim()
    : ""
  if (result.isError === true)
    return mcpFailure(digest, account, response.headers)
  if (id === "parallel") {
    const data = result.structuredContent
    return structuredResults(isRecord(data) ? data.results : undefined)
  }
  if (!digest) return invalidResponse()
  const results = parseExaResults(digest)
  return results.length ? render(results) : { ok: true, text: digest }
}

function structuredResults(rows: unknown): WebSearchOutcome {
  if (!Array.isArray(rows)) return invalidResponse()
  if (!rows.length) return { ok: true, text: "No results found.", links: [] }
  const results: SearchResult[] = []
  for (const item of rows) {
    if (!isRecord(item) || typeof item.url !== "string") continue
    const published = item.publish_date ?? item.published_date
    const content = Array.isArray(item.excerpts)
      ? item.excerpts
          .filter((excerpt) => typeof excerpt === "string")
          .join("\n")
      : item.content
    results.push({
      title: typeof item.title === "string" ? item.title : "",
      url: item.url,
      ...(typeof published === "string" ? { published } : {}),
      ...(typeof content === "string" ? { content } : {}),
    })
  }
  return render(results)
}

function render(results: SearchResult[]): WebSearchOutcome {
  const digest = formatSearchResults(results)
  return digest.links.length ? { ok: true, ...digest } : invalidResponse()
}

function mcpFailure(
  detail: string,
  account: string,
  headers: Headers,
): WebSearchOutcome {
  if (
    /unauthori[sz]ed|forbidden|access denied|permission denied|invalid api key|\b(?:401|403)\b/i.test(
      detail,
    )
  )
    return {
      ok: false,
      code: "search_access_denied",
      message: "Search access denied.",
    }
  // Keyless MCP quota errors also arrive in successful HTTP envelopes.
  if (
    /rate.?limit|quota|too many requests|credits? (?:exhausted|depleted)|\b429\b/i.test(
      detail,
    )
  )
    return cooldown(account, headers)
  return {
    ok: false,
    code: "search_error",
    message: "Search MCP returned an error.",
  }
}

function rateLimited(until: number): WebSearchOutcome {
  const seconds = Math.max(0, Math.ceil((until - Date.now()) / 1000))
  return {
    ok: false,
    code: "search_rate_limited",
    message: `Search rate limit or quota reached. Retry after ${seconds} seconds.`,
  }
}

function cooldown(account: string, headers: Headers): WebSearchOutcome {
  const now = Date.now()
  const retry = headers.get("retry-after")?.trim()
  const requested =
    retry && /^\d+$/.test(retry)
      ? now + Number(retry) * 1000
      : Date.parse(retry ?? "")
  // Without server guidance, suppress bursts for one search window. A
  // concurrent, shorter cooldown cannot invalidate a longer deadline.
  const until = Math.max(
    retryAtByAccount.get(account) ?? now,
    Number.isSafeInteger(requested) ? requested : now + SEARCH_WINDOW_MS,
  )
  for (const [key, deadline] of retryAtByAccount)
    if (deadline <= now) retryAtByAccount.delete(key)
  if (until > now) retryAtByAccount.set(account, until)
  return rateLimited(until)
}

async function readBody(response: Response): Promise<string | undefined> {
  if (!response.body) return
  const chunks: Uint8Array[] = []
  let received = 0
  for await (const chunk of response.body) {
    received += chunk.byteLength
    if (received > MAX_RESPONSE_BYTES) return
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString("utf8")
}

// Both MCP endpoints accept a direct tools/call, replying with JSON or SSE.
// Skip notifications and replies to other calls on the stream.
function mcpReply(text: string): Record<string, unknown> | undefined {
  for (const frame of text.trim().split(/\r?\n\r?\n/)) {
    const data = frame.startsWith("{")
      ? frame
      : frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n")
    const payload = parseJson(data)
    if (
      isRecord(payload) &&
      !("method" in payload) &&
      (!("id" in payload) || payload.id === 1)
    )
      return payload
  }
}

function invalidResponse(): WebSearchOutcome {
  return {
    ok: false,
    code: "search_error",
    message: "Invalid search service response.",
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}
