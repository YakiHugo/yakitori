import { expect, it } from "vitest"
import { presentTool } from "../../src/gui/tool-presentation.ts"
import { projectAcpTool } from "../../src/shared/acp-tool-activity.ts"

it("resolves Grok backend search results without treating them as file searches", () => {
  const pending = {
    kind: "search",
    title: "X search:",
    rawInput: { variant: "XSearch", backend: true },
  }
  const project = (wire: Record<string, unknown>) =>
    projectAcpTool(wire, "grok_search", "turn_1", false)
  expect(project(pending).execution).toMatchObject({
    type: "web_search",
    name: "x_search",
    query: "",
  })
  const completed = project({
    ...pending,
    status: "completed",
    rawOutput: {
      name: "x_keyword_search",
      input: JSON.stringify({ query: "from:example" }),
    },
  })
  expect(completed.execution).toMatchObject({
    type: "web_search",
    name: "x_search",
    query: "from:example",
  })
  const page = project({
    ...pending,
    status: "completed",
    rawOutput: { name: "x_thread_fetch", input: '{"post_id":"1234"}' },
  })
  expect(page.execution).toMatchObject({
    type: "web_fetch",
    url: "https://x.com/i/status/1234",
  })
  const source = { title: "Example", url: "https://example.org/" }
  const web = project({
    kind: "search",
    title: "Web search:",
    status: "completed",
    rawInput: { variant: "WebSearch", backend: true },
    rawOutput: {
      action: {
        type: "search",
        query: "example",
        sources: [source, source, { url: "javascript:alert(1)" }],
      },
    },
  })
  expect(presentTool(web).detail).toMatchObject({
    kind: "links",
    links: [source],
  })
})

it("preserves the server and tool from x.ai namespaced MCP calls", () => {
  const entry = projectAcpTool(
    {
      title: "docs__search",
      rawInput: { query: "settings" },
      _meta: { "x.ai/tool": { name: "docs__search", namespace: "mcp" } },
    },
    "grok_mcp",
    "turn_1",
    false,
  )
  expect(entry.execution).toMatchObject({
    type: "mcp_tool_call",
    name: "docs__search",
    input: { query: "settings" },
  })
})

it("shows the failure and the committed part of an incomplete batch", () => {
  expect(
    presentTool({
      kind: "tool",
      turnId: "turn_1",
      toolCallId: "tool_edit_file",
      state: "failed",
      resultError: true,
      resultText: "write_failed: Could not write src/b.ts.",
      execution: {
        itemId: "item_edit_file",
        toolCallId: "tool_edit_file",
        name: "edit_file",
        input: {},
        requiresPermission: false,
        type: "file_change",
        request: { operation: "edit", paths: ["src/a.ts", "src/b.ts"] },
        changes: [{ path: "src/a.ts", kind: "update" }],
        exact: false,
      },
    }),
  ).toMatchObject({
    subject: "src/a.ts",
    meta: ["partial"],
    detail: {
      kind: "file_changes",
      changes: [{ path: "src/a.ts" }],
      errorText: "write_failed: Could not write src/b.ts.",
    },
  })
})
