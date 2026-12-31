import { isDeepStrictEqual } from "node:util"
import type { WebSearchConfiguration } from "../../protocol/configuration.ts"
import {
  SEARCH_WINDOW_MS,
  type WebSearchFailureCode,
  type WebSearchOutcome,
} from "./web-search-results.ts"
import { searchWebApi, type WebSearchHttpOptions } from "./web-search-http.ts"
import type { RuntimeTool, ToolExecutionResult } from "./types.ts"
import { plainToolName } from "./tool-name.ts"
import { noToolApprovalRequired } from "./approval-requirements.ts"
import {
  completeWebSearchExecution,
  webSearchExecution,
} from "./execution-descriptors.ts"

// Keep the original Exa destination and credential behavior until the user
// explicitly chooses which additional services may receive a query.
const DEFAULT_SEARCH: WebSearchConfiguration = {
  providers: ["exa"],
  useEnvironmentKeys: true,
}
const MAX_QUERY_CHARACTERS = 2_048
const CITATION_REMINDER =
  "Cite the relevant URLs from these results as markdown links when you use them."

export type WebSearchProvider = (
  query: string,
  signal?: AbortSignal,
) => Promise<WebSearchOutcome>

export type WebSearchProviderOptions = WebSearchHttpOptions & {
  readonly readConfiguration?: () => Promise<WebSearchConfiguration | undefined>
  readonly claude?: WebSearchProvider
  readonly timeoutMs?: number
}

export function createWebSearchProvider(
  options: WebSearchProviderOptions = {},
): WebSearchProvider {
  return async (query, signal) => {
    const deadline = performance.now() + (options.timeoutMs ?? SEARCH_WINDOW_MS)
    const config = (await options.readConfiguration?.()) ?? DEFAULT_SEARCH
    const failures: string[] = []
    let code: WebSearchFailureCode = "search_error"
    for (const [index, id] of config.providers.entries()) {
      // A settings change may withdraw permission while an earlier provider
      // is in flight. Never forward an existing query to a newly selected one.
      if (
        index > 0 &&
        options.readConfiguration &&
        !isDeepStrictEqual(
          config,
          (await options.readConfiguration()) ?? DEFAULT_SEARCH,
        )
      )
        return {
          ok: false,
          code: "search_error",
          message: "Web search settings changed. Retry the search.",
        }
      if (signal?.aborted) return aborted()
      // Divide the remaining budget, returning unused time to later services.
      const remaining = deadline - performance.now()
      if (remaining <= 0)
        return {
          ok: false,
          code: "search_timeout",
          message: "Web search timed out.",
        }
      const timeout = AbortSignal.timeout(
        Math.ceil(remaining / (config.providers.length - index)),
      )
      const attempt = signal ? AbortSignal.any([signal, timeout]) : timeout
      const result =
        id === "claude"
          ? await options.claude?.(query, attempt)
          : await searchWebApi(
              id,
              query,
              attempt,
              config.useEnvironmentKeys === true,
              options,
            )
      if (signal?.aborted) return aborted()
      if (timeout.aborted) {
        code = "search_timeout"
        failures.push(`${id}: timed out`)
      } else if (!result) {
        code = "search_error"
        failures.push("Claude Code is unavailable.")
      } else if (result.ok) {
        return { ...result, provider: id }
      } else {
        code = result.code
        failures.push(`${id}: ${result.message}`)
        if (
          result.terminal ||
          code === "aborted" ||
          code === "search_access_denied"
        )
          break
      }
    }
    return { ok: false, code, message: failures.join("\n") }
  }
}

function aborted(): WebSearchOutcome {
  return { ok: false, code: "aborted", message: "web_search was aborted." }
}

export type WebSearchToolOptions = {
  readonly provider?: WebSearchProvider
}

export function createWebSearchTool(
  options: WebSearchToolOptions = {},
): RuntimeTool {
  const provider = options.provider ?? createWebSearchProvider()
  return {
    toolName: plainToolName("web_search"),
    description:
      "Search the web for current information beyond the model's knowledge cutoff. Returns a digest of relevant results with URLs. Include the current year in the query for time-sensitive topics. Follow up with web_fetch to read the full content of a result URL. Read-only.",
    approvalRequirement(input) {
      const parsed = parseWebSearchInput(input)
      return parsed.ok
        ? { kind: "approval", action: "network_fetch", subject: parsed.query }
        : noToolApprovalRequired
    },
    effect: "observe",
    supportsParallelToolCalls: true,
    describeExecution: webSearchExecution,
    completeExecution: completeWebSearchExecution,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: {
          type: "string",
          minLength: 1,
          maxLength: MAX_QUERY_CHARACTERS,
          description: "The search query.",
        },
      },
      required: ["query"],
    },
    async execute(input, context): Promise<ToolExecutionResult> {
      const parsed = parseWebSearchInput(input)
      if (!parsed.ok) return failure("invalid_tool_input", parsed.message)
      if (context.signal?.aborted) {
        return failure(
          "aborted",
          "web_search was aborted before the request started.",
        )
      }
      const outcome = await provider(parsed.query, context.signal)
      if (!outcome.ok) return failure(outcome.code, outcome.message)
      const content = `${outcome.text}\n\n${CITATION_REMINDER}`
      return {
        ok: true,
        output: {
          query: parsed.query,
          characters: outcome.text.length,
          ...(outcome.provider && { provider: outcome.provider }),
          links: outcome.links ?? extractLinks(outcome.text),
          content,
        },
        content,
      }
    },
  }
}

function extractLinks(text: string): readonly {
  readonly title: string
  readonly url: string
}[] {
  const links: { title: string; url: string }[] = []
  const seen = new Set<string>()
  for (const line of text.split("\n")) {
    for (const match of line.matchAll(/https?:\/\/[^\s)>\]}]+/gu)) {
      const url = match[0].replace(/[.,;:]$/, "")
      if (seen.has(url)) continue
      seen.add(url)
      const before = line.slice(0, match.index).replace(/^\s*\d+[.)]\s*/, "")
      const title = before.replace(/[\s—–:-]+$/, "").trim()
      links.push({ title: title === "" ? url : title, url })
    }
  }
  return links
}

function parseWebSearchInput(
  input: unknown,
):
  | { readonly ok: true; readonly query: string }
  | { readonly ok: false; readonly message: string } {
  if (
    typeof input !== "object" ||
    input === null ||
    Array.isArray(input) ||
    typeof (input as Record<string, unknown>).query !== "string"
  ) {
    return { ok: false, message: "web_search query must be a string." }
  }
  const query = (input as Record<string, unknown>).query as string
  if (query.trim().length === 0 || query.length > MAX_QUERY_CHARACTERS) {
    return {
      ok: false,
      message: `web_search query must be 1-${MAX_QUERY_CHARACTERS} characters.`,
    }
  }
  return { ok: true, query }
}

function failure(code: string, message: string): ToolExecutionResult {
  return {
    ok: false,
    code,
    message,
    content: `${code}: ${message}`,
  }
}
