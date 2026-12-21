import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { createRolloutAssets } from "../../../src/core/rollout-assets.ts"
import {
  isModelMessage,
  type ModelToolResultMessage,
} from "../../../src/kernel/events.ts"
import { createSessionId } from "../../../src/kernel/ids.ts"
import type { JsonValue } from "../../../src/kernel/index.ts"
import { toAnthropicMessages } from "../../../src/runtime/providers/anthropic-provider.ts"
import { toolContentText } from "../../../src/runtime/models/model-tool-content.ts"
import { toOpenAIInput } from "../../../src/runtime/providers/openai-provider.ts"
import { mcpResult } from "../../../src/runtime/tools/mcp-result.ts"
import { createReadFileTool } from "../../../src/runtime/tools/read-file.ts"
import {
  createReadDocumentTool,
  createViewImageTool,
} from "../../../src/runtime/tools/read-media.ts"
import { finalizeToolOutput } from "../../../src/runtime/tools/result-output.ts"
import { createUnifiedExecTools } from "../../../src/runtime/tools/unified-exec.ts"
import { createWebFetchTool } from "../../../src/runtime/tools/web-fetch.ts"
import { pdfFixture } from "./pdf-fixture.ts"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  )
})
async function context() {
  const root = await mkdtemp(join(tmpdir(), "yakitori-output-"))
  roots.push(root)
  const rolloutId = createSessionId()
  await mkdir(join(root, "files", rolloutId), { recursive: true })
  return {
    workspaceRoot: root,
    rolloutId,
    toolCallId: "call_output",
    rolloutAssets: createRolloutAssets(root, {
      withMutationLease: async (_id, mutate) => mutate(),
    }),
  }
}
const budget = { maxBytes: 1024, maxLines: 20 }
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAGUlEQVQokWP4z8BAEmIY1cAwGkr/h2vSAACQ+f8BxdOlvwAAAABJRU5ErkJggg==",
  "base64",
)

describe("tool result persistence and model projection", () => {
  it("keeps MCP text/image/PDF/text order and offloads the combined text only once", async () => {
    const ctx = await context()
    const pdf = pdfFixture(["Document content"])
    const first = "before 😀\n".repeat(200)
    const result = await mcpResult(
      {
        content: [
          { type: "text", text: first },
          {
            type: "image",
            mimeType: "image/png",
            data: png.toString("base64"),
          },
          { type: "text", text: "between" },
          {
            type: "resource",
            resource: {
              uri: "file:///report.pdf",
              mimeType: "application/pdf",
              blob: pdf.toString("base64"),
            },
          },
          { type: "text", text: "after" },
        ],
        _meta: { privateState: "host-only" },
      },
      ctx,
    )
    const saves = vi.spyOn(ctx.rolloutAssets, "saveToolFile")
    const full = await finalizeToolOutput(
      result,
      { maxBytes: 20_000, maxLines: 1000 },
      ctx,
    )
    expect(full.content).toEqual([
      { type: "text", text: first },
      { type: "text", text: "[Image attached]" },
      expect.objectContaining({
        type: "image",
        file: {
          rolloutId: ctx.rolloutId,
          path: "tools/call_output/media-1.png",
        },
      }),
      { type: "text", text: "between" },
      { type: "text", text: "[Document attached]" },
      expect.objectContaining({
        type: "document",
        file: {
          rolloutId: ctx.rolloutId,
          path: "tools/call_output/media-3.pdf",
        },
      }),
      { type: "text", text: "after" },
    ])
    expect(saves).not.toHaveBeenCalled()
    const bounded = await finalizeToolOutput(result, budget, ctx)
    const reduced = await finalizeToolOutput(
      result,
      { maxBytes: 1, maxLines: 1 },
      ctx,
    )
    expect(toolContentText(reduced.content)).toBe(
      join(
        ctx.workspaceRoot,
        "files",
        ctx.rolloutId,
        "tools",
        ctx.toolCallId,
        "result.txt",
      ),
    )
    expect(saves).toHaveBeenCalledTimes(1)
    expect(saves.mock.calls[0]?.[2]).toBe("result.txt")
    expect(saves.mock.calls[0]?.[3].toString()).toBe(
      `${first}\n[Image attached]\nbetween\n[Document attached]\nafter`,
    )
    expect(bounded.content.filter((part) => part.type !== "text")).toEqual(
      full.content.filter((part) => part.type !== "text"),
    )
    expect(
      Buffer.byteLength(toolContentText(bounded.content)),
    ).toBeLessThanOrEqual(budget.maxBytes)
    expect(
      toolContentText(bounded.content).split("\n").length,
    ).toBeLessThanOrEqual(budget.maxLines)
    expect(JSON.stringify(bounded)).not.toContain("host-only")
  })

  it("projects structured MCP results with text and keeps metadata host-only", async () => {
    const ctx = await context()
    const result = await mcpResult(
      {
        content: [{ type: "text", text: "Found one item" }],
        structuredContent: { items: ["item-1"] },
        _meta: { privateState: "host-only" },
      },
      ctx,
    )
    expect(result.output).toMatchObject({
      _meta: { privateState: "host-only" },
    })
    const projected = await finalizeToolOutput(result, budget, ctx)
    expect(toolContentText(projected.content)).toBe(
      'Found one item\n{"items":["item-1"]}',
    )
    expect(JSON.stringify(projected)).not.toContain("host-only")
    const empty = await mcpResult(
      { content: [], _meta: { privateState: "host-only" } },
      ctx,
    )
    expect(empty.content).toBe("")
  })

  it.each([
    {
      name: "objects with reordered keys",
      text: '{"count":1,"items":[{"name":"One","id":1}]}',
      structured: { items: [{ id: 1, name: "One" }], count: 1 },
    },
    {
      name: "pretty JSON in a fence",
      text: 'Found one item:\n```json\n{\n  "items": ["item-1"]\n}\n```',
      structured: { items: ["item-1"] },
    },
    {
      name: "JSON in prose",
      text: 'Step [1]: result {"items":["item-1"]}. Finished.',
      structured: { items: ["item-1"] },
    },
    {
      name: "an array",
      text: 'Items: [{"name":"One","id":1}]',
      structured: [{ id: 1, name: "One" }],
    },
    {
      name: "a string",
      text: "Report with {braces} and [brackets]",
      structured: "Report with {braces} and [brackets]",
    },
  ] satisfies {
    name: string
    text: string
    structured: JsonValue
  }[])("projects $name once while preserving full MCP output", async ({
    text,
    structured,
  }) => {
    const ctx = await context()
    const input = {
      content: [{ type: "text", text }],
      structuredContent: structured,
      _meta: { privateState: "host-only" },
    }
    const result = await mcpResult(input, ctx)
    const projected = await finalizeToolOutput(result, budget, ctx)
    expect(toolContentText(projected.content)).toBe(text)
    expect(JSON.stringify(projected)).not.toContain("host-only")
    expect(result.output).toEqual(input)
  })

  it.each([
    {
      text: '{"items":[2,1]}',
      expected: '{"items":[2,1]}\n{"items":[1,2]}',
    },
    {
      text: '{"items":[1,2],"extra":true}',
      expected: '{"items":[1,2],"extra":true}\n{"items":[1,2]}',
    },
    {
      text: 'Malformed {"items":[1,2]',
      expected: 'Malformed {"items":[1,2]\n{"items":[1,2]}',
    },
  ])("retains structured data when text differs: $text", async ({
    text,
    expected,
  }) => {
    const ctx = await context()
    const result = await mcpResult(
      {
        content: [{ type: "text", text }],
        structuredContent: { items: [1, 2] },
      },
      ctx,
    )
    expect(
      toolContentText((await finalizeToolOutput(result, budget, ctx)).content),
    ).toBe(expected)
  })

  it("retains full text for a second read while bounding the model preview", async () => {
    const ctx = await context()
    const full = Array.from({ length: 150 }, (_, index) => `row ${index}`).join(
      "\n",
    )
    const result = await finalizeToolOutput(
      { ok: true, output: {}, content: full },
      budget,
      ctx,
    )
    expect(
      Buffer.byteLength(toolContentText(result.content)),
    ).toBeLessThanOrEqual(1024)
    const path = toolContentText(result.content).match(
      /saved to (.+?)\. Use/,
    )?.[1]
    if (path === undefined) throw new Error("Missing recovery path")
    expect(await readFile(path, "utf8")).toBe(full)
    const later = await createReadFileTool().execute(
      { path: path, offset: 140, limit: 10 },
      ctx,
    )
    expect(later.content).toContain("row 148")
  })

  it("protects command status and retains the omitted middle in the log", async () => {
    const ctx = await context()
    const [exec, stdin] = createUnifiedExecTools()
    if (exec === undefined || stdin === undefined)
      throw new Error("Missing exec tools")
    try {
      const result = await exec.execute(
        {
          cmd: `node -e 'process.stdout.write("HEAD\\n" + "x".repeat(70000) + "\\nMIDDLE\\n" + "y".repeat(70000) + "\\nTAIL");setTimeout(()=>{},1000)'`,
          yield_time_ms: 250,
        },
        ctx,
      )
      expect(result.ok).toBe(true)
      const output = result.output as {
        session_id: number
        output_file: string
      }
      const projected = await finalizeToolOutput(result, budget, ctx)
      expect(toolContentText(projected.content)).toContain(
        `session ID ${output.session_id}`,
      )
      expect(toolContentText(projected.content)).toContain(output.output_file)
      expect(toolContentText(projected.content)).toContain("TAIL")
      expect(
        Buffer.byteLength(toolContentText(projected.content)),
      ).toBeLessThanOrEqual(1024)
      expect(await readFile(output.output_file, "utf8")).toContain("MIDDLE")
      const tiny = await finalizeToolOutput(
        result,
        { maxBytes: 24, maxLines: 1 },
        ctx,
      )
      expect(toolContentText(tiny.content)).toBe(
        `session_id=${output.session_id} ${output.output_file}`,
      )
      const poll = { ...ctx, toolCallId: "poll" }
      const finished = await stdin.execute({ session_id: output.session_id }, poll)
      expect(finished.output).toMatchObject({
        exit_code: 0,
        output_file: output.output_file,
      })
      expect(finished.output).not.toHaveProperty("logReference")
      const last = await finalizeToolOutput(finished, budget, poll)
      for (const preview of [projected, tiny, last]) {
        expect(preview.recoveryFiles?.map(ctx.rolloutAssets.resolve)).toEqual([
          output.output_file,
        ])
      }
    } finally {
      await exec.dispose?.()
    }
  })

  it("snapshots image bytes independently of the original file and serializes native media", async () => {
    const ctx = await context()
    const path = join(ctx.workspaceRoot, "screen.png")
    await writeFile(path, png)
    const result = await createViewImageTool().execute({ path }, ctx)
    const { toolContentTruncated, ...projected } = await finalizeToolOutput(
      result,
      budget,
      ctx,
    )
    expect(toolContentTruncated).toBe(false)
    const stored: ModelToolResultMessage = {
      role: "tool",
      toolCallId: "call_output",
      ...projected,
    }
    expect(isModelMessage(JSON.parse(JSON.stringify(stored)))).toBe(true)
    await rm(path)
    const image = stored.content.filter((block) => block.type === "image")?.[0]
    if (image === undefined) throw new Error("Missing image")
    if (image.file === undefined) throw new Error("Missing image snapshot")
    const recovered = await ctx.rolloutAssets.read(image.file)
    expect(recovered).toEqual(png)
    const request: ModelToolResultMessage = {
      ...stored,
      content: [
        ...stored.content.filter((block) => block.type !== "image"),
        {
          type: "image",
          mediaType: image.mediaType,
          data: recovered.toString("base64"),
        },
      ],
    }
    expect(toOpenAIInput([request])).toMatchObject([
      {
        type: "function_call_output",
        output: [
          { type: "input_text" },
          {
            type: "input_image",
            image_url: `data:image/png;base64,${png.toString("base64")}`,
          },
        ],
      },
    ])
    expect(JSON.stringify(toAnthropicMessages([request]))).toContain(
      '"type":"image"',
    )
    expect(JSON.stringify(result.output)).not.toContain(png.toString("base64"))
  })

  it.each([
    "image",
    "resource",
  ] as const)("preserves MCP %s images when long text is offloaded", async (type) => {
    const ctx = await context()
    const result = await mcpResult(
      {
        content: [
          { type: "text", text: "long text\n".repeat(1000) },
          type === "image"
            ? {
                type: "image",
                mimeType: "image/png",
                data: png.toString("base64"),
              }
            : {
                type: "resource",
                resource: {
                  uri: "demo://image",
                  mimeType: "image/png",
                  blob: png.toString("base64"),
                },
              },
        ],
      },
      ctx,
    )
    const projected = await finalizeToolOutput(result, budget, ctx)
    expect(
      projected.content.filter((block) => block.type === "image"),
    ).toHaveLength(1)
    const file = projected.content.filter(
      (block) => block.type === "image",
    )?.[0]?.file
    if (!file) throw new Error("Missing MCP image snapshot")
    expect(await ctx.rolloutAssets.read(file)).toEqual(png)
    expect(toolContentText(projected.content)).toContain("Full text saved")
    expect(JSON.stringify(result.output)).not.toContain(png.toString("base64"))
    expect(
      Buffer.byteLength(toolContentText(projected.content)),
    ).toBeLessThanOrEqual(1024)
  })

  it("keeps PDF snapshots and uses provider-native document inputs", async () => {
    const ctx = await context()
    const path = join(ctx.workspaceRoot, "document.pdf")
    const pdf = pdfFixture(["Native PDF"])
    await writeFile(path, pdf)
    const result = await createReadDocumentTool().execute(
      { path },
      {
        ...ctx,
        documentReading: { nativePdf: true, images: true },
      },
    )
    const projected = await finalizeToolOutput(result, budget, ctx)
    const document = projected.content.filter(
      (block) => block.type === "document",
    )?.[0]
    if (document === undefined) throw new Error("Missing document")
    await rm(path)
    const bytes = await ctx.rolloutAssets.read(document.file)
    expect(bytes).toEqual(pdf)
    const message: ModelToolResultMessage = {
      role: "tool",
      toolCallId: "call_output",
      ...projected,
      content: projected.content.map((block) =>
        block.type === "document"
          ? { ...block, data: bytes.toString("base64") }
          : block,
      ),
    }
    expect(toOpenAIInput([message])).toMatchObject([
      {
        output: [
          { type: "input_text" },
          { type: "input_file", filename: "document.pdf" },
        ],
      },
    ])
    expect(JSON.stringify(toAnthropicMessages([message]))).toContain(
      '"type":"document"',
    )
    expect(toOpenAIInput([message], false, "custom")).toEqual(
      toOpenAIInput([message], false, "openai"),
    )
  })

  it("saves the entire fetched page before applying its own preview cap", async () => {
    const ctx = await context()
    const page = `front\n${"body\n".repeat(3000)}UNIQUE_PAGE_END`
    const server = createServer((_request, response) => {
      response.setHeader("content-type", "text/plain")
      response.end(page)
    })
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    try {
      const address = server.address()
      if (address === null || typeof address === "string")
        throw new Error("Missing server address")
      const result = await createWebFetchTool({
        maxTextCharacters: 500,
      }).execute({ url: `http://127.0.0.1:${address.port}` }, ctx)
      const projected = await finalizeToolOutput(result, budget, ctx)
      const path = toolContentText(projected.content).match(
        /saved to (.+?)\. Use/,
      )?.[1]
      if (path === undefined) throw new Error("Missing recovery path")
      const tiny = await finalizeToolOutput(
        result,
        { maxBytes: 24, maxLines: 1 },
        ctx,
      )
      expect(toolContentText(tiny.content)).toBe(path)
      for (const preview of [projected, tiny])
        expect(preview.recoveryFiles?.map(ctx.rolloutAssets.resolve)).toEqual([
          path,
        ])
      expect(await readFile(path, "utf8")).toContain("UNIQUE_PAGE_END")
      expect(toolContentText(projected.content)).not.toContain(
        "UNIQUE_PAGE_END",
      )
      expect(
        Buffer.byteLength(toolContentText(projected.content)),
      ).toBeLessThanOrEqual(1024)
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      )
    }
  })

  it("keeps directory pages and read failures inside read_file's own preview", async () => {
    const ctx = await context()
    const saves = vi.spyOn(ctx.rolloutAssets, "saveToolFile")
    for (let n = 0; n < 8; n++)
      await writeFile(join(ctx.workspaceRoot, `entry-with-a-name-${n}.ts`), "")
    const tool = createReadFileTool()
    const limit = { maxBytes: 72, maxLines: 2 }
    const listing = await tool.execute({ path: "." }, ctx)
    const error = await tool.execute(
      { path: ".", ["unknown".repeat(30)]: true },
      ctx,
    )
    expect(listing.ok).toBe(true)
    expect(error.ok).toBe(false)
    for (const result of [listing, error]) {
      const projected = await finalizeToolOutput(
        result,
        limit,
        ctx,
        "result.txt",
        "read_file",
      )
      expect(projected.toolContentTruncated).toBe(true)
      expect(
        Buffer.byteLength(toolContentText(projected.content)),
      ).toBeLessThanOrEqual(limit.maxBytes)
    }
    expect(saves).not.toHaveBeenCalled()
  })

  it("does not recursively offload a paginated file read", async () => {
    const ctx = await context()
    await writeFile(
      join(ctx.workspaceRoot, "large.txt"),
      "a line\n".repeat(100),
    )
    const result = await createReadFileTool().execute(
      { path: "large.txt" },
      ctx,
    )
    const projected = await finalizeToolOutput(
      result,
      { maxBytes: 512, maxLines: 1 },
      ctx,
    )
    expect(toolContentText(projected.content)).toContain(
      "Read preview truncated",
    )
    expect(toolContentText(projected.content)).not.toContain("saved to")
  })
})
