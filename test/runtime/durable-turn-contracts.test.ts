import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AgentThread } from "../../src/core/agent-thread.ts"
import { createRolloutAssets } from "../../src/core/rollout-assets.ts"
import type {
  SessionEvent,
  SubmitTurnInput,
} from "../../src/core/session-io.ts"
import { ThreadManager } from "../../src/core/thread-manager.ts"
import { createUserInput } from "../../src/core/user-input.ts"
import { createSessionId } from "../../src/kernel/ids.ts"
import {
  type ModelContentBlock,
  ModelStopReason,
  type StreamFn,
} from "../../src/runtime/models/model.ts"
import { createModelRequestStream } from "../../src/runtime/models/model-request.ts"
import { toOpenAIInput } from "../../src/runtime/providers/openai-provider.ts"
import { createViewImageTool } from "../../src/runtime/tools/read-media.ts"
import { createRunScriptTool } from "../../src/runtime/tools/run-script.ts"
import { mediaPresentation } from "../../src/runtime/tools/result-output.ts"
import {
  createToolRegistry,
  plainToolName,
  type RuntimeTool,
} from "../../src/runtime/tools/registry.ts"
import { createTurnProcessor } from "../../src/runtime/turn-processor.ts"
import { pngImageBytes } from "../fixtures/images.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { createFauxProvider } from "../support/faux-provider.ts"
import {
  openTestSqliteThreadStore,
  readJournal,
} from "../support/sqlite-thread-store.ts"

const testHome = vi.hoisted(() => ({ path: "" }))
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  homedir: () => testHome.path,
}))
const cleanups: Array<() => Promise<void>> = []
beforeEach(async () => {
  testHome.path = await mkdtemp(join(tmpdir(), "yakitori-durable-turn-"))
})
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  await rm(testHome.path, { recursive: true, force: true })
})

describe("durable Turn execution contracts", () => {
  it.each([
    "assistant",
    "tool",
  ] as const)("stops at a rejected %s journal entry without dispatching or repeating an unrecorded action", async (role) => {
    const failedWrite = deferred()
    let requests = 0
    const stream: StreamFn = async function* () {
      requests++
      const first = {
        type: "tool_call" as const,
        id: "change",
        name: "save",
        input: {},
      }
      yield { type: "output_item", itemId: "early", content: [first] }
      await failedWrite.promise
      // Even a provider that ignores cancellation cannot trigger another write.
      const late = { ...first, id: "late" }
      yield { type: "output_item", itemId: "late", content: [late] }
      yield {
        type: "response",
        response: {
          stopReason: ModelStopReason.ToolUse,
          content: [first, late],
        },
      }
    }
    const effects: string[] = []
    const runtime = await createRuntime(stream, [
      {
        ...tool("save"),
        effect: "mutate",
        async execute() {
          effects.push("saved")
          return { ok: true, content: "saved", output: "saved" }
        },
      },
    ])
    using db = new DatabaseSync(join(runtime.root, "sessions.sqlite"))
    db.exec(`CREATE TRIGGER fail_record BEFORE INSERT ON session_events
        WHEN NEW.event_type = 'response_item' AND json_extract(NEW.payload, '$.item.item.role') = '${role}'
        BEGIN SELECT RAISE(ABORT, 'journal write failed'); END`)
    const thread = await runtime.createThread()
    await thread.startIfIdle(input("apply", "write_failure"))
    const events = await throughTerminal(thread, (event) => {
      if (event.type === "session.error" && event.operation === "persistence")
        failedWrite.resolve()
    })
    expect(events.at(-1)?.type).toBe("turn.failed")
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "session.error",
        operation: "persistence",
      }),
    )
    expect(requests).toBe(1)
    const history = thread.snapshot().context.history
    expect(history.some((item) => item.item.role === role)).toBe(false)
    if (role === "tool")
      expect(thread.agentStatus).toMatchObject({
        errored: expect.stringContaining("may already have taken effect"),
      })
    expect(
      history.flatMap(({ item }) =>
        item.role === "assistant"
          ? item.content
              .filter((block) => block.type === "tool_call")
              .map((call) => call.id)
          : [],
      ),
    ).toEqual(role === "tool" ? ["change"] : [])
    await runtime.manager.shutdown()
    const reopened = await createRuntime(stream)
    const resumed = await reopened.manager.resumeThread(thread.id)
    expect(resumed?.snapshot().context.history).toEqual(history)
    expect(effects).toEqual(role === "tool" ? ["saved"] : [])
  })

  it("appends screenshots without rewriting any previous model input or losing the originals", async () => {
    const screenshotCalls = [
      "first",
      "second",
      "third",
      "fourth",
      "fifth",
      "sixth",
    ]
    const provider = createFauxProvider([
      ...screenshotCalls.map((id) => ({
        stopReason: ModelStopReason.ToolUse,
        content: [
          { type: "tool_call", id, name: "browser_capture", input: {} },
        ] satisfies ModelContentBlock[],
      })),
      {
        content: [
          { type: "text", text: "done" },
          {
            type: "image_output",
            image: {
              type: "image",
              mediaType: "image/png",
              data: pngImageBytes().toString("base64"),
            },
          },
        ],
      },
      {
        assertRequest(request) {
          expect(request.compaction).toBe("local")
        },
        content: [
          {
            type: "text",
            text: `User asked for screenshots. See ${join(testHome.path, "files", "unrelated", "fake.png")}`,
          },
        ],
      },
    ])
    const image = pngImageBytes()
    const runtime = await createRuntime(provider.stream, [
      {
        ...tool("browser_capture"),
        exposure: "deferred",
        async execute(_input, context) {
          assert(
            context.rolloutAssets && context.rolloutId && context.toolCallId,
          )
          const saved = await context.rolloutAssets.saveToolFile(
            context.rolloutId,
            context.toolCallId,
            "capture.png",
            image,
          )
          return {
            ok: true,
            output: {},
            content: "",
            presentation: mediaPresentation({
              content: [
                {
                  type: "image",
                  file: saved.reference,
                  sizeBytes: image.length,
                  mediaType: "image/png",
                },
              ],
            }),
          }
        },
      },
    ])
    const thread = await runtime.createThread()
    await thread.startIfIdle(input("Take six screenshots", "screenshots_turn"))
    const journal = await assertDurableTerminal(
      runtime.root,
      thread.id,
      "screenshots_turn",
      "completed",
      await throughTerminal(thread),
    )

    expect(provider.requests[0]?.messages).toContainEqual(
      expect.objectContaining({
        role: "developer",
        content: expect.arrayContaining([
          expect.objectContaining({
            text: expect.stringContaining(
              "For web pages in Yakitori, prefer the browser tools",
            ),
          }),
        ]),
      }),
    )
    const requestResults =
      provider.requests
        .at(-1)
        ?.messages.filter((message) => message.role === "tool") ?? []
    expect(
      requestResults
        .filter((message) =>
          message.content.some((block) => block.type === "image"),
        )
        .map((message) => message.toolCallId),
    ).toEqual(screenshotCalls)
    for (const [index, request] of provider.requests.entries()) {
      const previous = provider.requests[index - 1]
      if (previous)
        expect(request.messages.slice(0, previous.messages.length)).toEqual(
          previous.messages,
        )
    }
    for (const toolCallId of screenshotCalls) {
      const path = join(
        runtime.root,
        "files",
        thread.id,
        "tools",
        toolCallId,
        "capture.png",
      )
      expect(await readFile(path)).toEqual(image)
    }
    expect(
      journal.flatMap(({ item }) =>
        item.type === "response_item" &&
        item.item.item.role === "tool" &&
        item.item.item.content.some((block) => block.type === "image")
          ? [item.item.item.toolCallId]
          : [],
      ),
    ).toEqual(screenshotCalls)
    const generated = thread.snapshot().context.history.flatMap(({ item }) =>
      item.role === "assistant"
        ? item.content.flatMap((block) =>
            block.type === "image_output" ? [block.image.file] : [],
          )
        : [],
    )[0]
    assert(generated && "rolloutId" in generated)
    const generatedPath = join(runtime.root, "files", thread.id, generated.path)
    await thread.compact("checkpoint")
    await throughTerminal(thread)
    const summaryRequest = provider.requests.at(-1)
    expect(
      summaryRequest?.messages.filter((message) => message.role === "tool"),
    ).toEqual(requestResults)
    const checkpoint = thread
      .snapshot()
      .context.history.find(({ item }) => item.role === "compaction")?.item
    assert(checkpoint?.role === "compaction" && checkpoint.mode === "summary")
    for (const id of screenshotCalls)
      expect(checkpoint.text).toContain(
        join(runtime.root, "files", thread.id, "tools", id, "capture.png"),
      )

    await runtime.manager.shutdown()
    const next = createFauxProvider([
      { content: [{ type: "text", text: "Checkpoint without paths" }] },
      { content: [{ type: "text", text: "ready" }] },
    ])
    const reopened = await createRuntime(next.stream)
    const resumed = await reopened.manager.resumeThread(thread.id)
    assert(resumed)
    await resumed.compact("second_checkpoint")
    expect((await throughTerminal(resumed)).at(-1)?.type).toBe("turn.completed")
    await resumed.startIfIdle(input("Which files?", "recover_images"))
    expect((await throughTerminal(resumed)).at(-1)?.type).toBe("turn.completed")
    const latest = next.requests
      .at(-1)
      ?.messages.find((message) => message.role === "compaction")
    assert(latest?.role === "compaction" && latest.mode === "summary")
    expect(latest.text).toContain("Checkpoint without paths")
    expect(latest.text).not.toContain("fake.png")
    expect(latest.text.split(generatedPath)).toHaveLength(2)
    expect(await readFile(generatedPath)).toEqual(image)
    for (const id of screenshotCalls) {
      const path = join(
        runtime.root,
        "files",
        thread.id,
        "tools",
        id,
        "capture.png",
      )
      expect(latest.text.split(path)).toHaveLength(2)
      expect(await readFile(path)).toEqual(image)
    }
  })

  it("attributes cache reads to the first retained fork request across a later revert", async () => {
    const provider = createFauxProvider(
      [10, 20, 30, 40, 50].map((cacheReadInputTokens) => ({
        content: [{ type: "text" as const, text: "done" }],
        usage: { inputTokens: 100, outputTokens: 1, cacheReadInputTokens },
      })),
    )
    const runtime = await createRuntime(provider.stream)
    async function sample(thread: AgentThread, id: string) {
      await thread.startIfIdle(input("Continue.", id))
      expect((await throughTerminal(thread)).at(-1)?.type).toBe("turn.completed")
    }
    const parent = await runtime.createThread()
    await sample(parent, "base")
    await sample(parent, "original")
    const { thread: fork } = await runtime.manager.forkThread({
      sourceThreadId: parent.id,
      beforeTurnId: "original",
    })
    await sample(fork, "first")
    await sample(fork, "removed")
    const { thread: edited } = await runtime.manager.revertThread({
      threadId: fork.id,
      beforeTurnId: "removed",
    })
    await sample(edited, "replacement")
    // Identical follow-ups at the same boundary should keep their wire prefix
    // even when the turn ID, writer segment and active thread change.
    const requests = provider.requests.map((request) =>
      JSON.stringify({
        system: request.system,
        tools: request.tools,
        cacheKey: request.cacheKey,
        input: toOpenAIInput(request.messages),
      }),
    )
    expect(requests[2]).toBe(requests[1])
    expect(requests[4]).toBe(requests[3])
    expect(contextReport(runtime.root, edited.id)).toMatchObject({
      turns: [
        { turnId: "base", inherited: true, firstRequestOnFork: false },
        {
          turnId: "first",
          inherited: false,
          firstRequestOnFork: true,
          firstRequest: { cacheReadFraction: 0.3 },
        },
        { turnId: "replacement", firstRequestOnFork: false },
      ],
    })
  })

  it("measures the first foreground fork request after a manual checkpoint and a local build failure", async () => {
    const provider = createFauxProvider([
      { content: [{ type: "text", text: "past result ".repeat(200) }] },
      { content: [{ type: "text", text: "omitted" }] },
      {
        content: [{ type: "text", text: "summary" }],
        usage: { inputTokens: 100, outputTokens: 1, cacheReadInputTokens: 10 },
      },
      {
        failure: {
          kind: "invalid_request",
          stage: "request_build",
          message: "Unsupported attachment",
          wireApi: "unknown",
          provider: "faux",
        },
      },
      {
        content: [{ type: "text", text: "accepted" }],
        usage: { inputTokens: 100, outputTokens: 1, cacheReadInputTokens: 70 },
      },
    ])
    const runtime = await createRuntime(provider.stream)
    const parent = await runtime.createThread()
    for (const id of ["base", "later"]) {
      await parent.startIfIdle(input("Go", id))
      await throughTerminal(parent)
    }
    const { thread } = await runtime.manager.forkThread({
      sourceThreadId: parent.id,
      beforeTurnId: "later",
    })
    await thread.compact("manual")
    await throughTerminal(thread)
    await thread.startIfIdle(input("Inspect", "local"))
    await throughTerminal(thread)
    await thread.startIfIdle(input("Continue", "accepted"))
    await throughTerminal(thread)
    expect(contextReport(runtime.root, thread.id)).toMatchObject({
      turns: [
        { turnId: "base", inherited: true },
        { turnId: "manual", firstRequestOnFork: false, firstRequest: null },
        { turnId: "local", firstRequestOnFork: false, firstRequestAfterLoad: null },
        {
          turnId: "accepted",
          firstRequestOnFork: true,
          firstRequestAfterLoad: true,
          firstRequest: { cacheReadFraction: 0.7, cacheWriteInputTokens: null },
        },
      ],
    })
  })

  it("starts a side chat from the parent's checkpoint and subsequent messages without replaying discarded output", async () => {
    const provider = createFauxProvider([
      { content: [{ type: "text", text: "discarded output ".repeat(1000) }] },
      { content: [{ type: "text", text: "parent checkpoint" }] },
      {
        content: [{ type: "text", text: "newer answer" }],
        usage: { inputTokens: 400, outputTokens: 10 },
      },
      { content: [{ type: "text", text: "side answer" }] },
    ])
    const runtime = await createRuntime(provider.stream)
    const parent = await runtime.createThread()
    await parent.startIfIdle(input("Prior request", "prior"))
    expect((await throughTerminal(parent)).at(-1)?.type).toBe("turn.completed")
    await parent.compact("checkpoint")
    expect((await throughTerminal(parent)).at(-1)?.type).toBe("turn.completed")
    await parent.startIfIdle(input("Continue", "later"))
    expect((await throughTerminal(parent)).at(-1)?.type).toBe("turn.completed")

    const side = await runtime.createSideThread(parent)
    const inherited = side.snapshot().context
    const measured = parent.snapshot().context
    expect(inherited.activeContextTokens).toBe(measured.activeContextTokens)
    expect(inherited.contextTokenHistoryAnchorItemId).toBeDefined()
    expect(inherited.contextTokenHistoryAnchorItemId).toBe(
      measured.contextTokenHistoryAnchorItemId,
    )
    expect(inherited.autoCompactPrefillTokens).toBe(400)
    await side.startIfIdle(input("Side request", "side"))
    expect((await throughTerminal(side)).at(-1)?.type).toBe("turn.completed")
    const request = JSON.stringify(provider.requests.at(-1)?.messages)
    expect(request).toContain("parent checkpoint")
    expect(request).toContain("newer answer")
    expect(request).toContain("Side request")
    expect(request).not.toContain("discarded output")
  })

  it("separates parent history and usage when a side chat reuses a turn ID", async () => {
    const provider = createFauxProvider([
      {
        content: [{ type: "text", text: "past context ".repeat(1000) }],
        usage: { inputTokens: 100, outputTokens: 1 },
      },
      {
        failure: {
          kind: "invalid_request",
          stage: "response_headers",
          status: 400,
          providerCode: "context_length_exceeded",
          message: "Request rejected",
          provider: "faux",
          wireApi: "openai_responses",
        },
      },
      {
        assertRequest(request) {
          expect(request.compaction).toBe("local")
          const messages = JSON.stringify(request.messages)
          expect(messages).toContain("past context")
          expect(messages).not.toContain("Side request")
        },
        content: [{ type: "text", text: "parent checkpoint" }],
      },
      {
        content: [{ type: "text", text: "done" }],
        usage: { inputTokens: 400, outputTokens: 1 },
      },
    ])
    const runtime = await createRuntime(provider.stream)
    const parent = await runtime.createThread()
    await parent.startIfIdle(input("Parent request", "same"))
    expect((await throughTerminal(parent)).at(-1)?.type).toBe("turn.completed")
    const side = await runtime.createSideThread(parent)
    await side.startIfIdle(input("Side request", "same"))
    const terminal = (await throughTerminal(side)).at(-1)
    expect(terminal?.type, JSON.stringify(terminal)).toBe("turn.completed")
    const retry = JSON.stringify(provider.requests.at(-1)?.messages)
    expect(retry).toContain("parent checkpoint")
    expect(retry).toContain("Frozen parent reference")
    expect(retry).not.toContain("past context")
    expect(retry.split("Side request")).toHaveLength(2)
    expect(contextReport(runtime.root, side.id)).toMatchObject({
      turns: [
        { turnId: "same", inherited: true, total: { inputTokens: 100 } },
        { turnId: "same", inherited: false, total: { inputTokens: 400 } },
      ],
    })
  })

  it("keeps the side chat attachment visible and its parent's image recoverable across restart", async () => {
    const provider = createFauxProvider([
      { content: [{ type: "text", text: "Parent response" }] },
      {
        failure: {
          stage: "request_build",
          kind: "invalid_request",
          providerCode: "media_budget_exceeded",
          message: "only one image fits",
          wireApi: "openai_chat_completions",
          provider: "faux",
        },
      },
      { content: [{ type: "text", text: "Side response" }] },
      { content: [{ type: "text", text: "Resumed" }] },
    ])
    const runtime = await createRuntime(provider.stream)
    async function submit(thread: AgentThread, name: string) {
      const id = thread.snapshot().metadata.rolloutId
      const draft = await runtime.assets.importAttachmentBytes(id, "draft", [
        { name, data: pngImageBytes() },
      ])
      const { attachments } = await runtime.assets.promoteAttachments(id, "same", draft)
      const image = attachments[0]
      assert(image)
      await thread.startIfIdle({
        submissionId: "same",
        content: inputFixture([{ type: "image", ...image }]),
      })
      expect((await throughTerminal(thread)).at(-1)?.type).toBe("turn.completed")
      return image.file
    }
    const parent = await runtime.createThread()
    const oldImage = await submit(parent, "old.png")
    const side = await runtime.createSideThread(parent)
    const newImage = await submit(side, "new.png")
    await runtime.manager.shutdown()
    const reopened = await createRuntime(provider.stream)
    const resumed = await reopened.manager.resumeThread(side.id)
    assert(resumed)
    await resumed.startIfIdle(input("Continue", "next"))
    expect((await throughTerminal(resumed)).at(-1)?.type).toBe("turn.completed")
    const imageFiles = provider.requests.map(({ messages }) =>
      messages.flatMap((message) =>
        message.role === "user"
          ? message.content.flatMap((block) => block.type === "image" ? [block.file] : [])
          : [],
      ),
    )
    expect(imageFiles).toEqual([[oldImage], [oldImage, newImage], [newImage], [newImage]])
    const path = reopened.assets.resolve(oldImage)
    expect(JSON.stringify(provider.requests.at(-1)?.messages)).toContain(path)
    expect(await readFile(path)).toEqual(pngImageBytes())
  })

  it.each(["fork", "side chat"])("keeps the script's own text and only displayed child files when compacting a %s", async (mode) => {
    const children: string[] = []
    const provider = createFauxProvider([
      {
        stopReason: ModelStopReason.ToolUse,
        content: [
          {
            type: "tool_call",
            id: "report",
            name: "run_script",
            input: {
              code: `show(await tools.call("view_image", {path:"photo.png"}))
                show(await tools.call("details"))
                await tools.call("details")
                return "x".repeat(96000)`,
            },
          },
        ],
      },
      { content: [{ type: "text", text: "done" }] },
      { content: [{ type: "text", text: "parent only" }] },
      { content: [{ type: "text", text: "Report produced" }] },
    ])
    const runtime = await createRuntime(provider.stream, [
      createRunScriptTool(),
      createViewImageTool(),
      {
        ...tool("details"),
        async execute(_input, context) {
          assert(context.toolCallId)
          children.push(context.toolCallId)
          return {
            ok: true,
            output: null,
            content: `detail ${children.length} `.repeat(3000),
          }
        },
      },
    ])
    const image = pngImageBytes()
    await appendFile(join(runtime.root, "photo.png"), image)
    const thread = await runtime.createThread()
    await thread.startIfIdle(input("Prepare report", "report_turn"))
    expect((await throughTerminal(thread)).at(-1)?.type).toBe("turn.completed")
    const shown = thread
      .snapshot()
      .context.history.flatMap(({ item }) =>
        item.role === "tool"
          ? item.content.filter((part) => part.type === "image")
          : [],
      )[0]
    assert(shown?.file && "rolloutId" in shown.file)
    const root = join(runtime.root, "files", thread.id)
    const photo = join(root, shown.file.path)
    const report = join(root, "tools", "report", "script-result.txt")
    const [displayed, hidden] = children.map((id) =>
      join(root, "tools", id, "result.txt"),
    )
    assert(displayed && hidden)
    expect(await readFile(displayed, "utf8")).toBe("detail 1 ".repeat(3000))
    expect(await readFile(hidden, "utf8")).toBe("detail 2 ".repeat(3000))
    expect(await readFile(photo)).toEqual(image)
    expect(await readFile(report, "utf8")).toContain("x".repeat(96000))
    await thread.startIfIdle(input("Continue in parent", "parent_only"))
    expect((await throughTerminal(thread)).at(-1)?.type).toBe("turn.completed")
    const child = mode === "side chat"
      ? await runtime.createSideThread(thread)
      : (await runtime.manager.forkThread({
          sourceThreadId: thread.id,
          beforeTurnId: "parent_only",
        })).thread
    await child.compact("save_report")
    expect((await throughTerminal(child)).at(-1)?.type).toBe("turn.completed")
    const summary = child.snapshot().context.history.at(-1)?.item
    assert(summary?.role === "compaction" && summary.mode === "summary")
    expect(summary.text).toContain(photo)
    expect(summary.text).toContain(report)
    expect(summary.text).toContain(displayed)
    expect(summary.text).not.toContain(hidden)
  })

  it("checkpoints old media first and gives the model paths for an unsendable new batch without rerunning tools", async () => {
    const calls: string[] = []
    const provider = createFauxProvider([
      ...["old", "new", "large", "tail"].map((id) => ({
        stopReason: ModelStopReason.ToolUse,
        content: [
          { type: "tool_call", name: "capture", id, input: {} },
        ] satisfies ModelContentBlock[],
      })),
      { content: [{ type: "text", text: "done" }] },
      {
        content: [{ type: "text", text: "resumed" }],
        usage: { inputTokens: 400, cacheReadInputTokens: 200 },
      },
      { content: [{ type: "text", text: "Screenshots taken." }] },
    ])
    let imageLimit = 3
    const limited: StreamFn = async function* (request) {
      const images = request.messages.flatMap((item) =>
        item.role === "tool"
          ? item.content.filter((block) => block.type === "image")
          : [],
      )
      if (images.length > imageLimit) {
        yield {
          type: "failure",
          failure: {
            stage: "request_build",
            kind: "invalid_request",
            providerCode: "media_budget_exceeded",
            message: "aggregate media limit",
            wireApi: "openai_chat_completions",
            provider: "faux",
          },
        }
        return
      }
      yield* provider.stream(request)
    }
    const runtime = await createRuntime(limited, [
      {
        ...tool("capture"),
        async execute(_input, context) {
          const { toolCallId, rolloutId, rolloutAssets } = context
          assert(toolCallId && rolloutId && rolloutAssets)
          calls.push(toolCallId)
          const bytes = pngImageBytes()
          const saved = await rolloutAssets.saveToolFile(
            rolloutId,
            toolCallId,
            "page.png",
            bytes,
          )
          return {
            ok: true,
            output: {},
            content: "",
            presentation: mediaPresentation({
              content: Array.from(
                { length: toolCallId === "large" ? 4 : 2 },
                () => ({
                  type: "image" as const,
                  file: saved.reference,
                  sizeBytes: bytes.length,
                  mediaType: "image/png" as const,
                }),
              ),
            }),
          }
        },
      },
    ])
    const thread = await runtime.createThread()
    await thread.startIfIdle(input("Read images", "media_turn"))
    const journal = await assertDurableTerminal(
      runtime.root,
      thread.id,
      "media_turn",
      "completed",
      await throughTerminal(thread),
    )
    expect(calls).toEqual(["old", "new", "large", "tail"])
    const after = provider.requests[2]?.messages.filter(
      (item) => item.role === "tool",
    )
    expect(after?.[0]?.content[0]).toMatchObject({
      type: "text",
      text: expect.stringContaining("old/page.png"),
    })
    expect(after?.[1]?.content.map((part) => part.type)).toEqual([
      "image",
      "image",
    ])
    const last = JSON.stringify(provider.requests.at(-1)?.messages)
    expect(last).toContain("large/page.png")
    expect(last).toContain("smaller batches")
    expect(
      journal.filter(({ item }) => item.type === "compacted"),
    ).toHaveLength(3)
    expect(
      journal.flatMap(({ item }) =>
        item.type === "response_item" && item.item.item.role === "tool"
          ? item.item.item.content.filter((part) => part.type === "image")
          : [],
      ),
    ).toHaveLength(10)
    await runtime.manager.shutdown()
    imageLimit = 1
    const reopened = await createRuntime(limited, [], "Updated constraint")
    const resumed = await reopened.manager.resumeThread(thread.id)
    assert(resumed)
    await resumed.startIfIdle(input("Resume work", "resume_media"))
    const recovered = await assertDurableTerminal(
      runtime.root,
      thread.id,
      "resume_media",
      "completed",
      await throughTerminal(resumed),
    )
    expect(recovered.at(-1)?.item).toMatchObject({
      metrics: {
        firstRequestAfterLoad: true,
        firstRequestUsage: { inputTokens: 400, cacheReadInputTokens: 200 },
      },
    })
    const messages = provider.requests.at(-1)?.messages
    expect(JSON.stringify(messages)).toContain("tail/page.png")
    expect(
      messages?.filter(
        (message) =>
          message.role === "developer" &&
          message.context?.type === "world_state" &&
          message.context.sectionId === "permissions",
      ),
    ).toHaveLength(1)
    expect(JSON.stringify(messages)).toContain("Updated constraint")
    await resumed.compact("after_media_limit")
    expect((await throughTerminal(resumed)).at(-1)?.type).toBe("turn.completed")
    const latest = resumed.snapshot().context.history.at(-1)?.item
    assert(latest?.role === "compaction" && latest.mode === "summary")
    for (const id of calls)
      expect(latest.text.split(`${id}/page.png`)).toHaveLength(2)
  })

  it.each([
    "recovered",
    "streamed",
    "rejected",
    "partial",
  ])("handles a %s input overflow without replaying completed effects", async (outcome) => {
    const rejection = {
      failure: {
        kind: "invalid_request",
        ...(outcome === "streamed"
          ? { stage: "model_event" as const }
          : { stage: "connect" as const, status: 400 }),
        providerCode: "context_length_exceeded",
        message: "Request rejected",
        provider: "faux",
        wireApi: "openai_responses",
      },
    } as const
    const provider = createFauxProvider([
      { content: [{ type: "text", text: "past context ".repeat(1000) }] },
      {
        stopReason: ModelStopReason.ToolUse,
        content: [{ type: "tool_call", id: "saved", name: "save", input: {} }],
      },
      {
        ...rejection,
        ...(outcome === "partial" ? { snapshots: ["already started"] } : {}),
      },
      {
        assertRequest(request) {
          expect(request.compaction).toBe("local")
          expect(JSON.stringify(request.messages)).not.toContain(
            "save exactly once",
          )
        },
        content: [{ type: "text", text: "older work" }],
      },
      outcome === "rejected"
        ? rejection
        : { content: [{ type: "text", text: "confirmed" }] },
    ])
    const log = join(testHome.path, "effects")
    const stream =
      outcome === "streamed"
        ? createModelRequestStream(provider.stream, {
            wireApi: "openai_responses",
            maxAttempts: 1,
          })
        : provider.stream
    const runtime = await createRuntime(stream, [
      {
        ...tool("save"),
        async execute() {
          await appendFile(log, "saved\n")
          return { ok: true, output: {}, content: "write succeeded" }
        },
      },
    ])
    const thread = await runtime.createThread()
    await thread.startIfIdle(input("Prepare", "past_turn"))
    await throughTerminal(thread)
    await thread.startIfIdle(input("save exactly once", "save_turn"))
    const journal = await assertDurableTerminal(
      runtime.root,
      thread.id,
      "save_turn",
      outcome === "recovered" || outcome === "streamed"
        ? "completed"
        : "failed",
      await throughTerminal(thread),
    )
    expect(await readFile(log, "utf8")).toEqual("saved\n")
    expect(
      journal.filter(({ item }) => item.type === "compacted"),
    ).toHaveLength(outcome === "partial" ? 0 : 1)
    expect(provider.callCount).toBe(outcome === "partial" ? 3 : 5)
    if (outcome === "partial") return
    const retry = provider.requests.at(-1)?.messages ?? []
    expect(JSON.stringify(retry)).toContain("older work")
    expect(JSON.stringify(retry)).not.toContain("past context")
    expect(JSON.stringify(retry).split("save exactly once")).toHaveLength(2)
    expect(retry.slice(-2)).toEqual(provider.requests[2]?.messages.slice(-2))
  })

  it("bounds rejected summary requests and retains the latest complete tool exchange", async () => {
    const ids = Array.from({ length: 16 }, (_, index) => `probe_${index}`)
    const provider = createFauxProvider([
      ...ids.map((id) => ({
        stopReason: ModelStopReason.ToolUse,
        content: [
          { type: "tool_call", id, name: "probe", input: { id } },
        ] satisfies ModelContentBlock[],
      })),
      { content: [{ type: "text", text: "finished" }] },
      { content: [{ type: "text", text: "partial checkpoint" }] },
    ])
    let requests = 0
    const limited: StreamFn = async function* (request) {
      if (request.compaction) {
        requests++
        const results = request.messages.filter(
          (message) => message.role === "tool",
        )
        if (results.some((message) => message.toolCallId === "probe_7"))
          throw new Error("context length exceeded")
        expect(results.at(-1)?.toolCallId).toBe("probe_15")
      }
      yield* provider.stream(request)
    }
    const runtime = await createRuntime(limited, [
      {
        ...tool("probe"),
        async execute(_input, context) {
          return {
            ok: true,
            output: {},
            content: `observed ${context.toolCallId}`,
          }
        },
      },
    ])
    const thread = await runtime.createThread()
    await thread.startIfIdle(input("Keep all files intact", "probe_turn"))
    expect((await throughTerminal(thread)).at(-1)?.type).toBe("turn.completed")
    await thread.compact("shrink_turn")
    const journal = await assertDurableTerminal(
      runtime.root,
      thread.id,
      "shrink_turn",
      "completed",
      await throughTerminal(thread),
    )
    expect(requests).toBeLessThanOrEqual(6)
    expect(
      journal.findLast(({ item }) => item.type === "turn_completed")?.item,
    ).toMatchObject({ metrics: { modelCalls: requests } })
    expect(JSON.stringify(thread.snapshot().context.history)).toContain(
      "Keep all files intact",
    )
    expect(
      journal.filter(({ item }) => item.type === "compacted"),
    ).toHaveLength(1)
  })

  it("interrupts uncooperative readiness without executing the tool or publishing a second terminal", async () => {
    const entered = deferred()
    const release = deferred()
    const provider = createFauxProvider([
      {
        stopReason: ModelStopReason.ToolUse,
        content: [
          { type: "tool_call", id: "stuck_ready", name: "stuck", input: {} },
        ],
      },
    ])
    const runtime = await createRuntime(provider.stream, [
      {
        ...tool("stuck"),
        async waitUntilReady() {
          entered.resolve()
          await release.promise
        },
        async execute(_input, context) {
          await appendFile(
            join(context.workspaceRoot, "unexpected-effect"),
            "executed\n",
          )
          return { ok: true, output: {}, content: "executed" }
        },
      },
    ])
    const thread = await runtime.createThread()
    await thread.startIfIdle(input("wait", "ready_turn"))
    await entered.promise
    let before: ReturnType<typeof readJournal>
    try {
      await thread.interrupt("stop readiness")
      before = await assertDurableTerminal(
        runtime.root,
        thread.id,
        "ready_turn",
        "interrupted",
        await throughTerminal(thread),
      )
      await expect(
        readFile(join(runtime.root, "unexpected-effect")),
      ).rejects.toMatchObject({ code: "ENOENT" })
    } finally {
      release.resolve()
      await runtime.manager.shutdown()
    }
    await expectNoLateOutput(thread)
    expect(readJournal(runtime.root, thread.id)).toEqual(before)
    expect(provider.callCount).toBe(1)
    await expect(
      readFile(join(runtime.root, "unexpected-effect")),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("reopens interrupted tool history and preserves usage and later provider failure diagnostics", async () => {
    const entered = deferred()
    const initial = createFauxProvider([
      {
        stopReason: ModelStopReason.ToolUse,
        usage: { inputTokens: 9, outputTokens: 2 },
        content: [
          { type: "tool_call", id: "tool_wait", name: "wait", input: {} },
        ],
      },
    ])
    const runtime = await createRuntime(initial.stream, [
      {
        ...tool("wait"),
        execute(_input, context) {
          entered.resolve()
          return new Promise((_resolve, reject) => {
            context.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("aborted", "AbortError")),
              { once: true },
            )
          })
        },
      },
    ])
    const thread = await runtime.createThread()
    await thread.startIfIdle(input("wait", "interrupted_turn"))
    await entered.promise
    await thread.interrupt("stop tool")
    const events = await throughTerminal(thread)
    const interrupted = await assertDurableTerminal(
      runtime.root,
      thread.id,
      "interrupted_turn",
      "interrupted",
      events,
    )
    expect(interrupted.at(-1)?.item).toMatchObject({
      usage: { inputTokens: 9, outputTokens: 2 },
      metrics: {
        firstRequestUsage: { inputTokens: 9, outputTokens: 2 },
        toolCalls: 1,
      },
    })
    await runtime.manager.shutdown()

    const resumedProvider = createFauxProvider([
      {
        assertRequest(request) {
          const calls = request.messages.filter(
            (message) =>
              message.role === "assistant" &&
              message.content.some(
                (block) =>
                  block.type === "tool_call" && block.id === "tool_wait",
              ),
          )
          expect(calls).toHaveLength(1)
          assert(calls[0] !== undefined)
          const callIndex = request.messages.indexOf(calls[0])
          expect(request.messages[callIndex + 1]).toMatchObject({
            role: "tool",
            toolCallId: "tool_wait",
            isError: true,
          })
          expect(
            request.messages.filter(
              (message) =>
                message.role === "tool" && message.toolCallId === "tool_wait",
            ),
          ).toHaveLength(1)
        },
        content: [{ type: "text", text: "recovered" }],
      },
      {
        failure: {
          kind: "provider_error",
          stage: "model_event",
          provider: "test",
          wireApi: "unknown",
          providerCode: "provider_failed",
          message: "provider failed",
        },
        usage: { inputTokens: 4, outputTokens: 1 },
      },
    ])
    const reopened = await createRuntime(resumedProvider.stream)
    const resumed = await reopened.manager.resumeThread(thread.id)
    assert(resumed !== undefined)
    await resumed.startIfIdle(input("continue", "recovery_turn"))
    await assertDurableTerminal(
      runtime.root,
      thread.id,
      "recovery_turn",
      "completed",
      await throughTerminal(resumed),
    )
    expect(resumed.agentStatus).toEqual({ completed: "recovered" })
    await resumed.startIfIdle(input("fail", "failure_turn"))
    const failed = await assertDurableTerminal(
      runtime.root,
      thread.id,
      "failure_turn",
      "failed",
      await throughTerminal(resumed),
    )
    expect(failed.at(-1)?.item).toMatchObject({
      usage: { inputTokens: 4, outputTokens: 1 },
      metrics: { firstRequestUsage: { inputTokens: 4, outputTokens: 1 } },
      error: {
        code: "model.provider_error",
        details: {
          kind: "provider_error",
          stage: "model_event",
          provider: "test",
          providerCode: "provider_failed",
        },
      },
    })
    await reopened.manager.shutdown()
    const stored = await (
      await openTestSqliteThreadStore(runtime.root)
    ).readThread(thread.id)
    expect(stored?.rollout).toEqual(failed)
    expect(initial.callCount).toBe(1)
    expect(resumedProvider.callCount).toBe(2)
  })

  it.each([
    "raw",
    "wrapped",
    "snapshot",
  ] as const)("durably orders interruption after observed usage even when the %s stream closes late", async (mode) => {
    const observed = deferred()
    const release = deferred()
    const stream: StreamFn = async function* (request) {
      if (mode === "snapshot")
        request.onUsageSnapshot?.({ inputTokens: 7, outputTokens: 2 })
      else
        yield {
          type: "response",
          response: {
            stopReason: ModelStopReason.EndTurn,
            content: [{ type: "text", text: "complete" }],
            usage: { inputTokens: 7, outputTokens: 2 },
          },
        }
      observed.resolve()
      await release.promise
    }
    const runtime = await createRuntime(
      mode === "raw"
        ? stream
        : createModelRequestStream(stream, { wireApi: "unknown" }),
    )
    const thread = await runtime.createThread()
    await thread.startIfIdle(input("run", "late_stream_turn"))
    await observed.promise
    const flushed = deferred()
    const releaseFlush = deferred()
    const flush = runtime.store.flushThread.bind(runtime.store)
    vi.spyOn(runtime.store, "flushThread").mockImplementation(async (id) => {
      await flush(id)
      const last = readJournal(runtime.root, id).at(-1)?.item
      if (
        last?.type === "turn_completed" &&
        last.turnId === "late_stream_turn"
      ) {
        flushed.resolve()
        await releaseFlush.promise
      }
    })
    await thread.interrupt("after usage")
    let published = false
    const terminal = throughTerminal(thread).then((events) => {
      published = true
      return events
    })
    try {
      await new Promise((resolve) => setTimeout(resolve, 150))
      if (mode === "raw") {
        expect(published).toBe(false)
        expect(thread.status).toBe("active")
      }
      release.resolve()
      // Race observable milestones, not a timeout, so skipping the barrier fails immediately.
      expect(
        await Promise.race([
          flushed.promise.then(() => "flushed"),
          terminal.then(() => "published"),
        ]),
      ).toBe("flushed")
      // Real journal bytes alone cannot prove the caller awaited the fsync barrier.
      expect(published).toBe(false)
    } finally {
      release.resolve()
      releaseFlush.resolve()
    }
    const events = await terminal
    const journal = await assertDurableTerminal(
      runtime.root,
      thread.id,
      "late_stream_turn",
      "interrupted",
      events,
    )
    expect(journal.at(-1)?.item).toMatchObject({
      usage: { inputTokens: 7, outputTokens: 2 },
      metrics: { firstRequestUsage: { inputTokens: 7, outputTokens: 2 } },
    })
    await runtime.manager.shutdown()
    await expectNoLateOutput(thread)
    expect(readJournal(runtime.root, thread.id)).toEqual(journal)
    const reopened = await openTestSqliteThreadStore(runtime.root)
    expect((await reopened.readThread(thread.id))?.rollout).toEqual(journal)
    expect((await reopened.readRawUsageRecords()).turns).toMatchObject([
      { inputTokens: 7, outputTokens: 2 },
    ])
  })

  it("rebuilds a disconnected attempt from completed filesystem effects and reopens that history without replaying the tool", async () => {
    const attemptClosed = deferred()
    const effectPath = join(testHome.path, "effects.log")
    const call = {
      type: "tool_call" as const,
      id: "write_once",
      name: "effect",
      input: {},
    }
    const completed = createFauxProvider([
      {
        assertRequest(request) {
          const callIndex = request.messages.findIndex(
            (message) =>
              message.role === "assistant" &&
              message.content.some(
                (block) => block.type === "tool_call" && block.id === call.id,
              ),
          )
          expect(callIndex).toBeGreaterThan(-1)
          expect(request.messages[callIndex + 1]).toMatchObject({
            role: "tool",
            toolCallId: call.id,
            content: [{ type: "text", text: "wrote receipt" }],
          })
        },
        content: [{ type: "text", text: "done" }],
        usage: { inputTokens: 5, outputTokens: 1 },
      },
    ])
    let attempts = 0
    const raw: StreamFn = async function* (request) {
      attempts += 1
      if (attempts > 1) {
        expect(await readFile(effectPath, "utf8")).toBe("applied\n")
        yield* completed.stream(request)
        return
      }
      try {
        yield { type: "output_item", itemId: "effect_call", content: [call] }
        yield {
          type: "failure",
          failure: {
            kind: "stream_disconnected",
            stage: "response_body",
            provider: "faux",
            wireApi: "unknown",
            message: "connection lost",
          },
          usage: { inputTokens: 9, outputTokens: 2 },
        }
      } finally {
        attemptClosed.resolve()
      }
    }
    const runtime = await createRuntime(
      createModelRequestStream(raw, {
        wireApi: "unknown",
        maxAttempts: 2,
        sleep: async () => {},
      }),
      [
        {
          ...tool("effect"),
          effect: "mutate",
          async execute() {
            // Finishing after the stream closes requires the retry boundary to drain tools.
            await attemptClosed.promise
            await appendFile(effectPath, "applied\n")
            return {
              ok: true,
              output: { receipt: "applied" },
              content: "wrote receipt",
            }
          },
        },
      ],
    )
    const thread = await runtime.createThread()
    await thread.startIfIdle(input("apply", "retry_turn"))
    const events = await throughTerminal(thread)
    expect(completed.requests[0]?.messages).toContainEqual({
      role: "tool",
      toolCallId: call.id,
      content: [{ type: "text", text: "wrote receipt" }],
    })
    expect(thread.agentStatus).toEqual({ completed: "done" })
    const journal = await assertDurableTerminal(
      runtime.root,
      thread.id,
      "retry_turn",
      "completed",
      events,
    )
    const history = journal.flatMap(({ item }) =>
      item.type === "response_item" ? [item.item.item] : [],
    )
    expect(
      history.filter(
        (message) => message.role === "tool" && message.toolCallId === call.id,
      ),
    ).toHaveLength(1)
    expect(journal.at(-1)?.item).toMatchObject({
      usage: { inputTokens: 14, outputTokens: 3 },
    })
    expect(attempts).toBe(2)
    expect(
      events.filter(
        (event) =>
          event.type === "runtime.warning" && event.code === "model.retry",
      ),
    ).toHaveLength(1)
    await runtime.manager.shutdown()

    const next = createFauxProvider([
      {
        assertRequest(request) {
          expect(
            request.messages.filter(
              (message) =>
                message.role === "tool" && message.toolCallId === call.id,
            ),
          ).toHaveLength(1)
          expect(request.messages).toContainEqual({
            role: "tool",
            toolCallId: call.id,
            content: [{ type: "text", text: "wrote receipt" }],
          })
        },
        content: [{ type: "text", text: "already applied" }],
        usage: { inputTokens: 100, outputTokens: 3, cacheReadInputTokens: 75 },
      },
    ])
    const reopened = await createRuntime(next.stream)
    const resumed = await reopened.manager.resumeThread(thread.id)
    assert(resumed !== undefined)
    await resumed.startIfIdle(input("what happened?", "after_reload"))
    const recovered = await assertDurableTerminal(
      runtime.root,
      thread.id,
      "after_reload",
      "completed",
      await throughTerminal(resumed),
    )
    expect(recovered.at(-1)?.item).toMatchObject({
      metrics: {
        firstRequestAfterLoad: true,
        firstRequestUsage: { inputTokens: 100, cacheReadInputTokens: 75 },
      },
    })
    expect(await readFile(effectPath, "utf8")).toBe("applied\n")
    expect(next.callCount).toBe(1)
  })
})

function contextReport(root: string, threadId: string): unknown {
  const journal = execFileSync(process.execPath, [
    "scripts/export-session.ts",
    "--database",
    join(root, "sessions.sqlite"),
    "--session",
    threadId,
  ])
  const report = execFileSync(
    process.execPath,
    ["scripts/measure-desktop.ts", "--context", "-"],
    { input: journal, encoding: "utf8" },
  )
  return JSON.parse(report)
}

async function createRuntime(
  stream: StreamFn,
  tools: RuntimeTool[] = [],
  instructions?: string,
) {
  const root = testHome.path
  const store = await openTestSqliteThreadStore(root)
  const assets = createRolloutAssets(root, {
    withMutationLease: (rolloutId, mutate) =>
      store.withRolloutAssetMutation(rolloutId, mutate),
  })
  const manager = new ThreadManager({
    store,
    createTurnProcessor: () =>
      createTurnProcessor({
        stream,
        toolRegistry: createToolRegistry(tools),
        rolloutAssets: assets,
        loadProjectInstructions: async () =>
          instructions ? { directory: root, text: instructions } : undefined,
      }),
  })
  cleanups.push(() => manager.shutdown())
  return {
    root,
    store,
    manager,
    assets,
    async createSideThread(parent: AgentThread) {
      const source = await store.readThreadSummary(parent.id)
      assert(source?.latestCompletionSeq)
      return manager.createSideThread({
        threadId: createSessionId(),
        source: {
          threadId: parent.id,
          rolloutId: parent.snapshot().metadata.rolloutId,
          throughSeq: source.latestCompletionSeq,
        },
      })
    },
    createThread: () =>
      manager.createThread({
        workingDirectory: root,
        mateId: "mate_test",
        mateRevisionId: "mate_revision_test",
      }),
  }
}

function tool(name: string): Omit<RuntimeTool, "execute"> {
  return {
    toolName: plainToolName(name),
    description: "Execution contract probe",
    inputSchema: { type: "object" },
    effect: "observe",
    approvalRequirement: { kind: "none" },
  }
}

function input(text: string, submissionId: string): SubmitTurnInput {
  return {
    submissionId,
    content: createUserInput(text),
  }
}

const terminalEvents = ["turn.completed", "turn.interrupted", "turn.failed"]

async function throughTerminal(
  thread: AgentThread,
  observe?: (event: SessionEvent) => void,
) {
  const events: SessionEvent[] = []
  for (;;) {
    const event = await thread.nextEvent()
    assert(event !== undefined, "Session ended before its terminal event")
    observe?.(event)
    events.push(event)
    if (terminalEvents.includes(event.type)) return events
  }
}

async function expectNoLateOutput(thread: AgentThread) {
  for (;;) {
    const event = await thread.nextEvent()
    if (event === undefined) return
    expect(["model.stream", ...terminalEvents]).not.toContain(event.type)
  }
}

async function assertDurableTerminal(
  root: string,
  rolloutId: string,
  turnId: string,
  outcome: "completed" | "interrupted" | "failed",
  events: SessionEvent[],
) {
  const terminalType =
    outcome === "completed"
      ? "turn.completed"
      : outcome === "interrupted"
        ? "turn.interrupted"
        : "turn.failed"
  expect(
    events
      .filter((event) =>
        ["turn.started", ...terminalEvents, "session.error"].includes(
          event.type,
        ),
      )
      .map((event) => event.type),
  ).toEqual(
    outcome === "failed"
      ? ["turn.started", "session.error", terminalType]
      : ["turn.started", terminalType],
  )
  expect(events.slice(0, -1)).toContainEqual(
    expect.objectContaining({
      type: "rollout.appended",
      records: expect.arrayContaining([
        expect.objectContaining({
          item: expect.objectContaining({
            type: "turn_completed",
            turnId,
            outcome,
          }),
        }),
      ]),
    }),
  )
  // Inspect the actual bytes at publication time, before shutdown can flush anything.
  const journal = readJournal(root, rolloutId)
  const terminals = journal.filter(
    ({ item }) => item.type === "turn_completed" && item.turnId === turnId,
  )
  expect(terminals).toHaveLength(1)
  expect(journal.at(-1)).toBe(terminals[0])
  expect(terminals[0]?.item).toMatchObject({ outcome })
  const start = journal.find(
    ({ item }) => item.type === "turn_started" && item.turnId === turnId,
  )
  assert(start !== undefined && terminals[0] !== undefined)
  expect(start.seq).toBeLessThan(terminals[0].seq)
  return journal
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((accept) => {
    resolve = accept
  })
  return { promise, resolve }
}
