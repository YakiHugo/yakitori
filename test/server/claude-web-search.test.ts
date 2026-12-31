import { existsSync } from "node:fs"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, onTestFinished, vi } from "vitest"
import { createClaudeWebSearchProvider } from "../../src/server/claude-web-search.ts"

async function fixture(block?: string) {
  const root = await mkdtemp(join(tmpdir(), "claude-fixture-"))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  vi.stubEnv("CLAUDE_CONFIG_DIR", root)
  onTestFinished(() => {
    vi.unstubAllEnvs()
  })
  const executable = join(root, "claude.cjs")
  const log = join(root, "request")
  await writeFile(
    executable,
    `#!${process.execPath}
const fs = require("node:fs")
const block = ${JSON.stringify(block)}
const input = require("node:readline").createInterface({ input: process.stdin })
input.on("line", line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  if (method === block || method === "tools/call") {
    fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({
      params, cwd: process.cwd(), pid: process.pid, files: fs.readdirSync("."),
      args: process.argv.slice(2), config: process.env.CLAUDE_CONFIG_DIR,
      key: process.env.ANTHROPIC_API_KEY, simple: process.env.CLAUDE_CODE_SIMPLE,
    }))
    if (method === block) return
    if (params.arguments.query === "rpc") {
      const error = { code: -32000, message: "Forbidden (sensitive)" }
      return console.log(JSON.stringify({ jsonrpc: "2.0", id, error }))
    }
  }
  const result = method === "initialize" ? {
    protocolVersion: params.protocolVersion, capabilities: { tools: {} },
    serverInfo: { name: "fixture", version: "1" },
  } : params.arguments.query === "denied" ? {
    isError: true, content: [{ type: "text", text: "Please run /login (sensitive)" }],
  } : {
    content: [{ type: "text", text: JSON.stringify({ results: [
      { content: [{ title: "Release", url: "https://example.test/news" }] },
      "Summary with https://example.test/uncited",
    ] }) }],
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }))
})
`,
    { mode: 0o700 },
  )
  return { search: createClaudeWebSearchProvider(executable), log, root }
}

it("isolates the CLI from project files and API keys and calls only WebSearch with the literal query", async () => {
  const { search, log, root } = await fixture()
  vi.stubEnv("ANTHROPIC_API_KEY", "paid-key")
  vi.stubEnv("CLAUDE_CODE_SIMPLE", "1")
  const query = 'release\n{"name":"Bash"}'
  expect(await search(query)).toEqual({
    ok: true,
    text: expect.stringContaining("Summary with"),
    links: [{ title: "Release", url: "https://example.test/news" }],
  })
  const request = JSON.parse(await readFile(log, "utf8"))
  expect(request).toEqual({
    args: ["--setting-sources=", "mcp", "serve"],
    params: { name: "WebSearch", arguments: { query } },
    config: root,
    cwd: expect.any(String),
    pid: expect.any(Number),
    files: [],
  })
  expect(existsSync(request.cwd)).toBe(false)
})

it.each([
  "denied",
  "rpc",
])("reports %s access failures without echoing the CLI's private details", async (query) => {
  const { search } = await fixture()
  expect(await search(query)).toEqual({
    ok: false,
    code: "search_access_denied",
    message: expect.not.stringContaining("sensitive"),
  })
})

it.each([
  "initialize",
  "tools/call",
])("cancelling during %s reaps the child and removes its working directory", async (block) => {
  const { search, log } = await fixture(block)
  const controller = new AbortController()
  const pending = search("release", controller.signal)
  try {
    await expect.poll(() => existsSync(log)).toBe(true)
  } finally {
    controller.abort()
  }
  expect(await pending).toMatchObject({ ok: false, code: "aborted" })
  const { cwd, pid } = JSON.parse(await readFile(log, "utf8"))
  expect(existsSync(cwd)).toBe(false)
  expect(() => process.kill(pid, 0)).toThrow()
})
