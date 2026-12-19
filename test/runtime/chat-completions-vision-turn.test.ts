import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import sharp from "sharp"
import { expect, it, vi } from "vitest"
import { ThreadManager } from "../../src/core/thread-manager.ts"
import { createProviderRegistry } from "../../src/runtime/models/provider-registry.ts"
import {
  createToolRegistry,
  plainToolName,
} from "../../src/runtime/tools/registry.ts"
import { createTurnProcessor } from "../../src/runtime/turn-processor.ts"
import { createConfiguredProvider } from "../../src/server/configured-provider.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { openTestSqliteThreadStore } from "../support/sqlite-thread-store.ts"

// Exercise distinct continuation formats here. Endpoint and model eligibility
// belong to the provider policy tests, without another SQLite session.
it.each([
  {
    service: "mimo",
    baseURL: "https://api.xiaomimimo.com/v1/",
    model: "mimo-v2.6-pro",
    detail: "original",
    reasoning: { reasoning_content: "Inspect first" },
    effort: undefined,
    includeUsage: false,
    wireDetail: undefined,
  },
  {
    service: "nvidia",
    baseURL: "https://integrate.api.nvidia.com/v1",
    model: "nvidia/nemotron-3.5-super-vl-120b-a12b",
    detail: "original",
    reasoning: { reasoning_content: "Inspect first" },
    effort: "high",
    includeUsage: true,
    wireDetail: "high",
  },
  {
    service: "reka",
    baseURL: "https://api.reka.ai/v1",
    model: "reka-edge-2603",
    detail: "high",
    reasoning: {},
    effort: undefined,
    includeUsage: false,
    wireDetail: undefined,
  },
  {
    service: "stepfun",
    baseURL: "https://api.stepfun.com/step_plan/v1",
    model: "step-3.7-flash",
    detail: "high",
    reasoning: { reasoning: "Inspect first" },
    effort: "medium",
    includeUsage: false,
    wireDetail: "high",
  },
] as const)("continues a $service tool call with the original image and its reasoning", async ({
  service,
  baseURL,
  model,
  detail,
  reasoning,
  effort,
  includeUsage,
  wireDetail,
}) => {
  const source = await sharp({
    create: {
      width: 3000,
      height: 100,
      channels: 4,
      background: { r: 20, g: 30, b: 40, alpha: 0.5 },
    },
  })
    .png()
    .toBuffer()
  const image = {
    type: "image",
    mediaType: "image/png",
    data: source.toString("base64"),
    detail,
  } as const
  const bodies: string[] = []
  const auth: (string | null)[] = []
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    auth.push(new Headers(init?.headers).get("authorization"))
    bodies.push(String(init?.body))
    const first = bodies.length === 1
    const delta = first
      ? {
          tool_calls: [
            {
              index: 0,
              id: "call_image",
              type: "function",
              function: { name: "inspect", arguments: "{}" },
            },
          ],
        }
      : { content: "Inspected" }
    const chunks = [
      { delta: reasoning, finish_reason: service === "stepfun" ? "" : null },
      {
        delta,
        finish_reason: first && service === "reka" ? "tool_calls" : "stop",
      },
    ]
    const data = chunks.map((choice) => {
      const chunk = {
        id: `chat_${bodies.length}`,
        choices: [{ index: 0, ...choice }],
      }
      return `data: ${JSON.stringify(chunk)}\n\n`
    })
    return new Response(`${data.join("")}data: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    })
  })

  const tools = createToolRegistry([
    {
      toolName: plainToolName("inspect"),
      description: "Inspect",
      inputSchema: { type: "object" },
      effect: "observe",
      approvalRequirement: { kind: "none" },
      async execute() {
        return {
          ok: true,
          output: "Image",
          content: "Image",
          presentation: { toModelContent: () => ({ content: [image] }) },
        }
      },
    },
  ])
  const providers = createProviderRegistry({
    personal: createConfiguredProvider(
      "personal",
      {
        name: "My account",
        service,
        baseURL,
        wireApi: "openai_chat_completions",
        models: [{ id: model }],
      },
      "test",
    ),
  })
  const root = await mkdtemp(join(tmpdir(), "yakitori-vision-"))
  const manager = new ThreadManager({
    store: await openTestSqliteThreadStore(root),
    createTurnProcessor: () =>
      createTurnProcessor({
        modelClient: providers.createClient(),
        provider: "personal",
        model,
        toolRegistry: tools,
        baseInstructions: "Inspect image",
        loadProjectInstructions: async () => undefined,
      }),
  })
  try {
    const thread = await manager.createThread({
      workingDirectory: root,
      mateId: "mate_test",
      mateRevisionId: "revision_test",
    })
    await thread.startIfIdle({
      content: inputFixture([{ type: "text", text: "Inspect" }]),
    })
    await expect
      .poll(() => thread.agentStatus)
      .toEqual({ completed: "Inspected" })
    expect(auth).toEqual(["Bearer test", "Bearer test"])
    const second = JSON.parse(bodies[1] ?? "")
    expect(second.reasoning_effort).toBe(effort)
    expect(second.stream_options).toEqual(
      includeUsage ? { include_usage: true } : undefined,
    )
    expect(second.messages[0]).toMatchObject({
      role: "system",
      content: expect.stringContaining("Inspect image"),
    })
    expect(second.messages.slice(-3)).toMatchObject([
      { role: "assistant", ...reasoning, tool_calls: [{ id: "call_image" }] },
      {
        role: "tool",
        tool_call_id: "call_image",
        content: expect.stringContaining("call_image"),
      },
      {
        role: "user",
        content: [
          { type: "text", text: expect.stringContaining("call_image") },
          {
            type: "image_url",
            image_url: { url: `data:image/png;base64,${image.data}` },
          },
        ],
      },
    ])
    expect(second.messages.at(-1).content[1].image_url.detail).toBe(wireDetail)
    const tool = thread
      .snapshot()
      .context.history.map((entry) => entry.item)
      .find((message) => message.role === "tool")
    expect(tool?.content).toContainEqual(image)
  } finally {
    await manager.shutdown()
    await providers.close()
    await tools.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
