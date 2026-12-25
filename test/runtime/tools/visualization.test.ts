import { fromMarkdown } from "mdast-util-from-markdown"
import { describe, expect, it } from "vitest"
import { isKernelEvent } from "../../../src/kernel/events.ts"
import { isJsonObject } from "../../../src/protocol/json.ts"
import { createPermissionGate } from "../../../src/runtime/permission-gate.ts"
import {
  completeToolItem,
  executeToolCalls,
} from "../../../src/runtime/tool-execution.ts"
import { createToolExecutionGate } from "../../../src/runtime/tool-execution-gate.ts"
import { createToolRegistry } from "../../../src/runtime/tools/registry.ts"
import { createVisibleFileObservations } from "../../../src/runtime/tools/visible-file-observations.ts"
import { createVisualizationTool } from "../../../src/runtime/tools/visualization.ts"

const name = "create_visualization"
const title = "布局 [A] & *B*"
const html = `<style>svg {fill: url(#gradient)}</style>
<svg><defs><linearGradient id="gradient"/></defs><rect width="20" height="20"/></svg>
<canvas data-chartjs></canvas>
<button>切换</button><script>document.querySelector("button").onclick = () => {}</script>`
const context = { workspaceRoot: "/workspace" }

describe("inline answer visualizations", () => {
  it("issues an anchor only on a successful direct call and keeps the original HTML in the receipt", async () => {
    const registry = createToolRegistry()
    const toolPlan = registry.finalize({
      enabledTrustedTools: new Set(registry.trustedToolNames()),
      customToolMode: "function",
      wireProtocol: "meta_dispatch",
    })
    const storage = {
      rolloutId: "rollout",
      rolloutAssets: undefined,
      historyOutputBudget: { maxBytes: 12000, maxLines: 2000 },
    }
    const turnId = "turn"
    const validCompleted = (item: unknown) =>
      isKernelEvent({ type: "item.completed", data: { turnId, item } })
    const nested: unknown[] = []
    const results = []
    try {
      expect(toolPlan.modelDefinitions.map((d) => d.name)).toContain(name)
      for await (const outcome of executeToolCalls({
        ...storage,
        ...context,
        turnId,
        threadId: "thread",
        signal: new AbortController().signal,
        documentReading: { nativePdf: false, images: false },
        toolPlan,
        permissionGate: createPermissionGate(),
        recordToolStarted: async (item) => {
          expect(
            isKernelEvent({ type: "item.started", data: { turnId, item } }),
          ).toBe(true)
          expect(item).not.toHaveProperty("visualizationId")
        },
        recordNestedToolResult: async (item) => {
          nested.push(item)
        },
        publishPermissionEvent: () => {
          throw new Error("Unexpected approval")
        },
        permissionTimeoutMs: 5000,
        approvalPolicy: "auto_file_tools",
        visibleFileObservations: createVisibleFileObservations(),
        toolExecutionGate: createToolExecutionGate(),
        reportOperationalFailure: (cause) => {
          throw cause
        },
        calls: [
          { type: "tool_call", id: "direct", name, input: { title, html } },
          {
            type: "tool_call",
            id: "script",
            name: "run_script",
            input: {
              code: 'return (await tools.call("create_visualization", args)).code',
              arguments: { title, html },
            },
          },
        ],
      }))
        results.push(outcome)

      const direct = results[0]
      if (!direct?.result.ok || !isJsonObject(direct.result.output))
        throw new Error("Missing accepted result")
      const { id, anchor } = direct.result.output
      expect(id).toMatch(/^viz_[a-f0-9-]+$/)
      expect(direct.result.output.title).toBe(title)
      if (typeof anchor !== "string") throw new Error("Missing anchor")
      expect(fromMarkdown(anchor)).toMatchObject({
        children: [
          {
            type: "paragraph",
            children: [
              {
                type: "link",
                url: `yakitori-viz:${id}`,
                children: [{ type: "text", value: title }],
              },
            ],
          },
        ],
      })
      expect(direct.result.content).toContain(anchor)
      expect(direct.result.content).toContain("Rendering is unconfirmed")
      expect(direct.result.content).not.toContain("<script>")
      const done = await completeToolItem(
        toolPlan,
        direct.item,
        "result",
        direct.result,
        { content: [{ type: "text", text: direct.result.content }] },
        storage,
      )
      expect(done).toMatchObject({
        type: "visualization",
        title,
        visualizationId: id,
        input: { title, html },
        requiresPermission: false,
      })
      expect(validCompleted(done)).toBe(true)
      expect(validCompleted({ ...done, input: { title } })).toBe(true)
      expect(
        isKernelEvent({
          type: "item.started",
          data: { turnId, item: { ...direct.item, visualizationId: id } },
        }),
      ).toBe(false)
      for (const change of [
        { name: "remote" },
        { parentToolCallId: "script" },
        { visualizationId: "viz_fake" },
        { visualizationId: undefined },
        { error: { code: "failed", message: "failed" } },
      ]) {
        expect(validCompleted({ ...done, ...change })).toBe(false)
      }
      expect(results[1]?.result).toMatchObject({
        ok: true,
        output: { value: "invalid_tool_input" },
      })
      expect(nested).toMatchObject([
        {
          type: "visualization",
          parentToolCallId: "script",
          error: { code: "invalid_tool_input" },
        },
      ])
      expect(validCompleted(nested[0])).toBe(true)
      expect(nested[0]).not.toHaveProperty("visualizationId")
    } finally {
      await toolPlan.release()
      await registry.dispose()
    }
  })

  it("respects a session allowlist without visualizations", async () => {
    const registry = createToolRegistry()
    const limited = registry.finalize({
      enabledTrustedTools: new Set(["read_file"]),
      customToolMode: "function",
      wireProtocol: "eager",
    })
    expect(limited.modelDefinitions.map((d) => d.name)).not.toContain(name)
    expect(await limited.execute(name, { title, html }, context)).toMatchObject(
      { ok: false, code: "unknown_tool" },
    )
    await limited.release()
    await registry.dispose()
  })

  it("limits decoded UTF-8 bytes and generates a fresh identity even for identical inputs", async () => {
    const tool = createVisualizationTool()
    const exact = `<p>${"界".repeat((256 * 1024 - 7) / 3)}</p>`
    const first = await tool.execute({ title, html: exact }, context)
    const second = await tool.execute({ title, html: exact }, context)
    if (
      !first.ok ||
      !second.ok ||
      !isJsonObject(first.output) ||
      !isJsonObject(second.output)
    )
      throw new Error("Expected two accepted fragments")
    expect(first.output.id).not.toBe(second.output.id)
    expect(
      await tool.execute({ title, html: `${exact} ` }, context),
    ).toMatchObject({ ok: false, code: "invalid_tool_input" })
  })

  it.each([
    ["an empty title", { title: "" }],
    ["a multi-line title", { title: "a\nb" }],
    ["a long title", { title: "a".repeat(161) }],
    ["invalid title Unicode", { title: String.fromCharCode(0xd800) }],
    ["a supplied identity", { id: "viz_00000000-0000-4000-8000-000000000000" }],
    ["a supplied path", { path: "report.html" }],
    ["a filename", { html: "report.html" }],
    ["a whole document", { html: "<!doctype html><body><p>Hello</p></body>" }],
    ["invalid Unicode", { html: `<p>${String.fromCharCode(0xd800)}</p>` }],
    ["script without markup", { html: "<script>alert(1)</script>" }],
    [
      "an external library",
      { html: '<p>A</p><script src="https://example.org/lib.js"></script>' },
    ],
    ["a local resource", { html: '<img src="file:///etc/hosts">' }],
    ["a picker", { html: '<input type="file">' }],
    ["an external link", { html: '<a href="https://example.org">A</a>' }],
    [
      "a remote stylesheet",
      { html: '<style>@import "theme.css"</style><p>A</p>' },
    ],
    [
      "a relative style resource",
      { html: '<div style="background:url(a.png)"></div>' },
    ],
    [
      "an external SVG resource",
      { html: '<svg><path fill="url(paints.svg#red)"/></svg>' },
    ],
  ])("refuses %s without issuing an identity", async (_label, change) => {
    const result = await createVisualizationTool().execute(
      { title, html, ...change },
      context,
    )
    expect(result).toMatchObject({ ok: false, code: "invalid_tool_input" })
    expect(result).not.toHaveProperty("output")
  })
})
