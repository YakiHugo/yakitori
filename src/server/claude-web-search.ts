import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CallToolResult } from "@modelcontextprotocol/client"
import { isJsonObject } from "../protocol/json.ts"
import type { WebSearchProvider } from "../runtime/tools/web-search.ts"
import {
  formatSearchResults,
  type WebSearchOutcome,
} from "../runtime/tools/web-search-results.ts"

export function createClaudeWebSearchProvider(
  executable: string,
): WebSearchProvider {
  return async (query, signal) => {
    try {
      signal?.throwIfAborted()
      const reply = await search(executable, query, signal)
      signal?.throwIfAborted()
      return results(reply)
    } catch (error) {
      return signal?.aborted
        ? { ok: false, code: "aborted", message: "web_search was aborted." }
        : failure(error instanceof Error ? error.message : "")
    }
  }
}

async function search(executable: string, query: string, signal?: AbortSignal) {
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import("@modelcontextprotocol/client"),
    import("@modelcontextprotocol/client/stdio"),
  ])
  // A failed initialize starts close without awaiting it. Join that teardown
  // before removing the child's working directory or starting a fallback.
  class SearchTransport extends StdioClientTransport {
    #closing?: Promise<void>
    override close() {
      this.#closing ??= super.close()
      return this.#closing
    }
  }
  const client = new Client({ name: "yakitori", version: "0.0.0" })
  const cwd = await mkdtemp(join(tmpdir(), "yakitori-claude-search-"))
  try {
    signal?.throwIfAborted()
    const config = process.env.CLAUDE_CONFIG_DIR
    const transport = new SearchTransport({
      command: executable,
      args: ["--setting-sources=", "mcp", "serve"],
      cwd,
      stderr: "ignore",
      // The SDK inherits HOME and PATH. Leave login to the local CLI without
      // forwarding the server's API keys or loading workspace instructions.
      env: {
        ...(config ? { CLAUDE_CONFIG_DIR: config } : {}),
        CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      },
    })
    const options = signal ? { signal } : {}
    await client.connect(transport, options)
    return await client.callTool(
      { name: "WebSearch", arguments: { query } },
      options,
    )
  } finally {
    await client
      .close()
      .finally(() => rm(cwd, { recursive: true, force: true }))
  }
}

// Classify both RPC and tool errors without returning private CLI details.
function failure(detail = ""): WebSearchOutcome {
  if (
    /\/login|not logged in|unauthori[sz]ed|forbidden|access denied|permission denied|\b40[13]\b/i.test(
      detail,
    )
  )
    return {
      ok: false,
      code: "search_access_denied",
      message: "Check your Claude Code login and WebSearch access.",
    }
  if (/rate.?limit|quota|too many requests|\b429\b/i.test(detail))
    return {
      ok: false,
      code: "search_rate_limited",
      message: "Claude Code WebSearch rate limit reached.",
    }
  return {
    ok: false,
    code: "search_error",
    message: "Claude Code WebSearch failed.",
  }
}

function results(reply: CallToolResult): WebSearchOutcome {
  const text = reply.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("\n")
  if (reply.isError) return failure(text)
  // Claude interleaves notes about the entire search with groups of links.
  const data: unknown = reply.structuredContent ?? JSON.parse(text)
  if (!isJsonObject(data) || !Array.isArray(data.results)) return failure()
  if (!data.results.length)
    return { ok: true, text: "No results found.", links: [] }
  const notes: string[] = []
  const links: { title: string; url: string; content?: string }[] = []
  for (const item of data.results) {
    if (typeof item === "string") notes.push(item.trim())
    else if (Array.isArray(item?.content)) {
      for (const link of item.content)
        if (typeof link?.title === "string" && typeof link.url === "string")
          links.push({ title: link.title, url: link.url })
    }
  }
  const summary = notes.join(" ").trim()
  if (links[0] && summary)
    links[0].content = `Claude's summary of all results: ${summary}`
  const formatted = formatSearchResults(links)
  return formatted.links.length ? { ok: true, ...formatted } : failure()
}
