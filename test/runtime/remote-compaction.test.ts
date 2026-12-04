import { openTestSqliteThreadStore } from "../support/sqlite-thread-store.ts"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import { ThreadManager } from "../../src/core/thread-manager.ts"
import {
  type ModelRequest,
  ModelStopReason,
  type StreamFn,
} from "../../src/runtime/models/model.ts"
import { createModelProvider } from "../../src/runtime/models/model-provider.ts"
import { createProviderRegistry } from "../../src/runtime/models/provider-registry.ts"
import { createTurnProcessor } from "../../src/runtime/turn-processor.ts"
import { createToolRegistry } from "../../src/runtime/tools/registry.ts"
import { opaqueCheckpoint } from "../fixtures/model-history.ts"
import { inputFixture } from "../fixtures/user-input.ts"

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const checkpoint = opaqueCheckpoint(
  { provider: "codex", model: "gpt-5.6-sol", scope: "codex:account" },
  "opaque-checkpoint",
  "cmp_one",
)

function nativeItems(request: ModelRequest) {
  return request.messages
    .filter((item) => item.role === "compaction" && item.mode === "opaque")
    .map(({ response: _response, ...item }) => item)
}

describe("provider-native compaction history", () => {
  it.each([
    "checkpoint_only",
    "native_window",
  ] as const)("retains the desktop refusal on the required side of a %s checkpoint", async (replacement) => {
    let calls = 0
    const stream: StreamFn = async function* (request) {
      if (request.compaction === "provider") {
        yield {
          type: "response",
          response: {
            stopReason: ModelStopReason.EndTurn,
            content: [],
            checkpoint,
            providerResponseId: "resp_compact",
          },
        }
      } else if (++calls === 1) {
        yield {
          type: "response",
          response: {
            stopReason: ModelStopReason.ToolUse,
            content: [
              {
                type: "tool_call",
                id: "input",
                name: "desktop_fixture",
                input: {},
              },
            ],
          },
        }
      } else {
        yield {
          type: "response",
          response: {
            stopReason: ModelStopReason.EndTurn,
            content: [{ type: "text", text: "done" }],
          },
        }
      }
    }
    const harness = await setup(
      stream,
      replacement,
      createToolRegistry([
        {
          toolName: { name: "desktop_fixture" },
          description: "Owned desktop fixture",
          inputSchema: { type: "object" },
          effect: "observe",
          supportsParallelToolCalls: true,
          approvalRequirement: { kind: "none" },
          async execute() {
            return {
              ok: false,
              code: "screen_locked",
              message: "Locked",
              content: "Locked",
              desktopFailureCodes: ["screen_locked"],
            }
          },
        },
      ]),
    )
    const thread = await harness
      .manager()
      .createThread({
        workingDirectory: harness.root,
        mateId: "mate",
        mateRevisionId: "rev",
      })
    await thread.startIfIdle({
      content: inputFixture([{ type: "text", text: "Observe the fixture" }]),
    })
    await expect.poll(() => thread.agentStatus).toEqual({ completed: "done" })
    await thread.compact("checkpoint")
    await expect.poll(() => thread.agentStatus).toEqual({ completed: null })
    const history = thread.snapshot().context.history
    const index = history.findIndex(({ desktopFailureCodes }) =>
      desktopFailureCodes?.includes("screen_locked"),
    )
    expect(index).toBeGreaterThanOrEqual(0)
    expect(history[index]?.item.role).toBe("developer")
    expect(
      history[index + (replacement === "native_window" ? -1 : 1)]?.item,
    ).toMatchObject({ role: "compaction", mode: "opaque" })
  })

  it.each([
    "server_error",
    "length",
  ])("bounds remote %s retries even after provisional output", async (failure) => {
    let attempts = 0
    const provider = createModelProvider({
      info: {
        id: "codex",
        wireApi: "openai_responses",
        capabilities: {
          compactionStrategy: {
            replacement: "checkpoint_only",
            maxAttempts: 3,
          },
        },
        retry: { maxAttempts: 10, sleep: async () => {} },
      },
      stream: async function* () {
        attempts += 1
        yield { type: "delta", text: "provisional output" }
        if (failure === "length") {
          yield {
            type: "response",
            response: {
              stopReason: ModelStopReason.Length,
              content: [{ type: "text", text: "partial native checkpoint" }],
              usage: { inputTokens: 10, outputTokens: 3 },
            },
          }
          return
        }
        yield {
          type: "failure",
          failure: {
            kind: "server_error",
            stage: "model_event",
            provider: "codex",
            wireApi: "openai_responses",
            providerCode: "transient",
            message: "retry",
          },
        }
      },
    })
    const session = provider.startTurn()
    const events = []
    try {
      for await (const event of session.stream({
        compaction: "provider",
        target: {
          provider: "codex",
          model: "gpt-5.6-sol",
          instructionProfileId: "codex",
        },
        system: [],
        messages: [],
        tools: [],
        toolWireProtocol: "eager",
      }))
        events.push(event)
    } finally {
      await session.close()
    }
    expect(attempts).toBe(3)
    expect(events.filter((event) => event.type === "failure")).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({
      type: "failure",
      failure: {
        kind: failure === "length" ? "provider_error" : "server_error",
      },
    })
    if (failure === "length") {
      expect(events.some((event) => event.type === "response")).toBe(false)
      expect(events.at(-1)).toMatchObject({
        usage: { inputTokens: 10, outputTokens: 3 },
      })
    }
  })
  it("samples after one compaction even if the replacement still estimates above the trigger", async () => {
    let normalCalls = 0
    let compactions = 0
    const stream: StreamFn = async function* (request) {
      if (request.compaction !== undefined) {
        compactions += 1
        if (compactions > 1)
          throw new Error("Repeated compaction without sampling")
        yield {
          type: "response",
          response: {
            stopReason: ModelStopReason.EndTurn,
            content: [],
            checkpoint: { ...checkpoint, estimatedTokens: 75_000 },
            providerResponseId: "resp_big",
          },
        }
        return
      }
      normalCalls += 1
      yield {
        type: "response",
        response: {
          stopReason: ModelStopReason.EndTurn,
          content: [{ type: "text", text: `sample ${normalCalls}` }],
          usage: { activeContextTokens: normalCalls === 1 ? 59_000 : 100 },
        },
      }
    }
    const harness = await setup(stream)
    const thread = await harness.manager().createThread({
      workingDirectory: harness.root,
      mateId: "mate",
      mateRevisionId: "revision",
    })
    await thread.startIfIdle({
      content: inputFixture([{ type: "text" as const, text: "start" }]),
    })
    await expect
      .poll(() => thread.agentStatus)
      .toEqual({ completed: "sample 1" })
    await thread.startIfIdle({
      content: inputFixture([{ type: "text" as const, text: "continue" }]),
    })
    await expect
      .poll(() => thread.agentStatus)
      .toEqual({ completed: "sample 2" })
    expect(compactions).toBe(1)
  })
  it("restores the native checkpoint and converts it through its owner before a cross-provider Turn", async () => {
    const requests: ModelRequest[] = []
    let normalCalls = 0
    const stream: StreamFn = async function* (request) {
      requests.push(request)
      if (request.compaction === "provider") {
        expect(request.target.provider).toBe("codex")
        yield {
          type: "response",
          response: {
            stopReason: ModelStopReason.EndTurn,
            content: [],
            checkpoint,
            providerResponseId: "resp_compact",
            usage: { inputTokens: 59_000, outputTokens: 20 },
          },
        }
        return
      }
      if (request.compaction === "local") {
        expect(request.target.provider).toBe("codex")
        expect(nativeItems(request)).toEqual([checkpoint])
        yield {
          type: "response",
          response: {
            stopReason: ModelStopReason.EndTurn,
            content: [
              {
                type: "text",
                text: "Portable progress: keep the public API unchanged.",
              },
            ],
          },
        }
        return
      }
      normalCalls += 1
      if (normalCalls === 2 || normalCalls === 3)
        expect(nativeItems(request)).toEqual([checkpoint])
      if (request.target.provider === "kimi-code") {
        expect(nativeItems(request)).toEqual([])
        expect(JSON.stringify(request.messages)).toContain("Portable progress")
        expect(JSON.stringify(request.messages)).toContain(
          "Do not change the public API.",
        )
      }
      yield {
        type: "response",
        response: {
          stopReason: ModelStopReason.EndTurn,
          content: [{ type: "text", text: `done ${normalCalls}` }],
          usage: { activeContextTokens: normalCalls === 1 ? 59_000 : 100 },
        },
      }
    }
    const harness = await setup(stream)
    const manager = harness.manager()
    const thread = await manager.createThread({
      workingDirectory: harness.root,
      mateId: "mate",
      mateRevisionId: "revision",
    })
    await thread.startIfIdle({
      content: inputFixture([
        { type: "text" as const, text: "Do not change the public API." },
      ]),
    })
    await expect.poll(() => thread.agentStatus).toEqual({ completed: "done 1" })
    await thread.startIfIdle({
      content: inputFixture([{ type: "text" as const, text: "Continue." }]),
    })
    await expect.poll(() => thread.agentStatus).toEqual({ completed: "done 2" })
    const stored = await harness.store.readThread(thread.id)
    const compacted = stored?.rollout.find(
      ({ item }) => item.type === "compacted",
    )
    expect(compacted?.item).toMatchObject({
      type: "compacted",
      summary: "",
      replacement: expect.arrayContaining([
        expect.objectContaining({
          item: expect.objectContaining(checkpoint),
        }),
      ]),
    })
    if (stored === undefined || compacted === undefined)
      throw new Error("missing persisted checkpoint")
    const sequence = stored.rollout
      .slice(stored.rollout.indexOf(compacted))
      .map(({ item }) => item.type)
    expect(sequence.slice(0, 3)).toEqual([
      "compacted",
      "token_count",
      "item_completed",
    ])
    expect(sequence.indexOf("world_state")).toBeGreaterThan(2)
    expect(sequence.indexOf("model_context")).toBeGreaterThan(
      sequence.indexOf("world_state"),
    )
    expect(stored.rollout.at(-1)?.item).toMatchObject({
      type: "turn_completed",
      usage: { inputTokens: 59_000, outputTokens: 20 },
    })
    await manager.shutdown()
    const resumedManager = harness.manager()
    const resumed = await resumedManager.resumeThread(thread.id)
    if (resumed === undefined) throw new Error("missing restored thread")
    await resumed.startIfIdle({
      content: inputFixture([
        { type: "text" as const, text: "Continue after restart." },
      ]),
    })
    await expect
      .poll(() => resumed.agentStatus)
      .toEqual({ completed: "done 3" })
    await resumed.startIfIdle({
      content: inputFixture([
        { type: "text" as const, text: "Continue with Kimi." },
      ]),
      modelSelection: { provider: "kimi-code", model: "kimi-k2.5" },
    })
    await expect
      .poll(() => resumed.agentStatus)
      .toEqual({ completed: "done 4" })
    expect(
      requests.filter((request) => request.compaction === "provider"),
    ).toHaveLength(1)
    expect(
      requests.filter((request) => request.compaction === "local"),
    ).toHaveLength(1)
  })

  it.each([
    "missing",
    "invalid",
    "failed",
  ])("keeps the old history after a %s native checkpoint response", async (failure) => {
    const stream: StreamFn = async function* (request) {
      if (request.compaction === undefined) {
        yield {
          type: "response",
          response: {
            stopReason: ModelStopReason.EndTurn,
            content: [{ type: "text", text: "old assistant state" }],
            usage: { activeContextTokens: 59_000 },
          },
        }
        return
      }
      if (failure === "failed") {
        yield {
          type: "failure",
          failure: {
            kind: "provider_error",
            stage: "model_event",
            provider: "codex",
            wireApi: "openai_responses",
            providerCode: "unavailable",
            message: "compaction failed",
          },
        }
        return
      }
      yield {
        type: "response",
        response: {
          stopReason: ModelStopReason.EndTurn,
          content: [],
          ...(failure === "missing"
            ? {}
            : { checkpoint: { ...checkpoint, native: [] } }),
          providerResponseId: "resp_failed",
        },
      }
    }
    const harness = await setup(stream)
    const thread = await harness.manager().createThread({
      workingDirectory: harness.root,
      mateId: "mate",
      mateRevisionId: "revision",
    })
    await thread.startIfIdle({
      content: inputFixture([
        { type: "text" as const, text: "original request" },
      ]),
    })
    await expect
      .poll(() => thread.agentStatus)
      .toEqual({ completed: "old assistant state" })
    await thread.startIfIdle({
      content: inputFixture([{ type: "text" as const, text: "continue" }]),
    })
    await expect.poll(() => thread.agentStatus).toHaveProperty("errored")
    expect(JSON.stringify(thread.snapshot().context.history)).toContain(
      "old assistant state",
    )
    const stored = await harness.store.readThread(thread.id)
    expect(stored?.rollout.some(({ item }) => item.type === "compacted")).toBe(
      false,
    )
    expect(
      stored?.rollout.some(
        ({ item }) =>
          item.type === "item_completed" &&
          item.item.type === "context_compaction" &&
          item.item.status === "failed",
      ),
    ).toBe(true)
  })
})

async function setup(
  stream: StreamFn,
  replacement: "native_window" | "checkpoint_only" = "checkpoint_only",
  tools?: ReturnType<typeof createToolRegistry>,
) {
  const root = await mkdtemp(join(tmpdir(), "yakitori-native-compact-"))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const store = await openTestSqliteThreadStore(root)
  const registry = createProviderRegistry(
    Object.fromEntries(
      ["codex", "kimi-code"].map((id) => [
        id,
        createModelProvider({
          info: {
            id,
            wireApi: id === "codex" ? "openai_responses" : "anthropic_messages",
            capabilities: {
              ...(id === "codex"
                ? {
                    compactionStrategy: {
                      replacement,
                      maxAttempts: 3,
                    },
                  }
                : {}),
            },
            retry: { maxAttempts: 1 },
          },
          stream,
          continuationScope: `${id}:account`,
        }),
      ]),
    ),
  )
  return {
    root,
    store,
    manager() {
      const manager = new ThreadManager({
        store,
        createTurnProcessor: () =>
          createTurnProcessor({
            modelClient: registry.createClient(),
            ...(tools ? { toolRegistry: tools } : {}),
            provider: "codex",
            model: "gpt-5.6-sol",
            modelContextWindowTokens: 60_000,
            loadProjectInstructions: async () => undefined,
          }),
      })
      cleanups.push(() => manager.shutdown())
      return manager
    },
  }
}
