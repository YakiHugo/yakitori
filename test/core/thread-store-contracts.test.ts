import { createTestSessionStorage } from "../support/session-storage.ts"
import { access, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import Anthropic from "@anthropic-ai/sdk"
import { afterEach, describe, expect, it } from "vitest"
import { ContextManager } from "../../src/core/context-manager.ts"
import { openTestSqliteThreadStore } from "../support/sqlite-thread-store.ts"
import { SqliteThreadStore } from "../../src/core/sqlite-thread-store.ts"
import type {
  ResponseItemEnvelope,
  RolloutItem,
  ThreadMetadata,
} from "../../src/core/rollout.ts"
import { createRolloutAssets } from "../../src/core/rollout-assets.ts"
import type {
  CreateThreadMetadata,
  ThreadStore,
} from "../../src/core/thread-store.ts"
import {
  kernelErrorFromUnknown,
  YakitoriErrorCode,
} from "../../src/kernel/errors.ts"
import { createAnthropicTurnTransport } from "../../src/runtime/providers/anthropic-provider.ts"
import { ModelFailureError } from "../../src/runtime/errors.ts"
import type { ModelStreamEvent } from "../../src/runtime/models/model.ts"
import { SessionConfiguration } from "../../src/runtime/session-configuration.ts"
import { requireStoredAssetSource } from "../support/asset-source.ts"
import { MemoryThreadStore } from "./memory-thread-store.ts"

const roots: string[] = []

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true })),
  )
})

describe("SqliteThreadStore", () => {
  it("seals new work and releases active writers, staged threads and fork reservations", async () => {
    const { root, store } = await createStore()
    const id = "thread_close"
    await createPersistentThread(store, metadata(id))
    await store.appendItems(id, [response("turn_close", "saved")])
    await store.prepareFork({
      sourceThreadId: id,
      boundary: { type: "latest" },
    })
    const staged = store.createThread(metadata("staged_close"))
    const usage = store.readRawUsageRecords()
    const closing = store.close()
    expect(store.close()).toBe(closing)
    await expect(store.appendItems(id, [])).rejects.toThrow(
      "Thread store is closed",
    )
    await Promise.all([staged, usage, closing])
    await expect(
      store.searchThreads({ searchTerm: "saved", limit: 1 }),
    ).rejects.toThrow("Thread store is closed")
    const files = await readdir(root)
    expect(files).not.toContain("thread-search.sqlite")
    expect(
      files.filter((file) => file.endsWith("-wal") || file.endsWith("-shm")),
    ).toEqual([])
    const reopened = await openTestSqliteThreadStore(root)
    try {
      expect(
        (await reopened.resumeThread(id))?.rollout.at(-1)?.item,
      ).toMatchObject({ type: "response_item" })
      await reopened.createThread(metadata("staged_close"))
    } finally {
      await reopened.close()
    }
  })

  it("reads the latest user prompt without the earlier prompt", async () => {
    const { store } = await createStore()
    const id = "thread_display_window"
    await createPersistentThread(store, metadata(id))
    const input = (
      inputId: string,
      text: string,
    ): Extract<RolloutItem, { type: "response_item" }> => ({
      type: "response_item",
      item: {
        id: inputId,
        turnId: inputId,
        createdAt: new Date().toISOString(),
        item: { role: "user", content: [{ type: "text", text }] },
      },
    })
    await store.appendItems(id, [
      input("input_early", "earlier"),
      { type: "turn_completed", turnId: "input_early", outcome: "completed" },
      input("input_latest", "current"),
    ])
    await store.shutdownThread(id)
    const window = await store.readDisplayWindow(id)
    expect(
      window?.records.map((entry) =>
        entry.item.type === "response_item"
          ? entry.item.item.id
          : entry.item.type,
      ),
    ).toEqual(["input_latest"])
    expect(window?.hasEarlier).toBe(true)
  })

  it("pages contiguous history through nested forks without exposing parent growth", async () => {
    const { store } = await createStore()
    const rootId = "thread_display_root"
    const childId = "thread_display_child"
    const leafId = "thread_display_leaf"
    const turn = (name: string): readonly RolloutItem[] => {
      const selection = { provider: "faux", model: "scripted" }
      const turnId = `turn_${name}`
      return [
        { type: "turn_started", turnId, inputItemId: `input_${name}` },
        {
          type: "turn_context",
          context: {
            turnId,
            selection,
            configuration: SessionConfiguration.create({
              selection,
              workspaceRoot: "/workspace",
              enabledTools: [],
              approvalPolicy: "always_approve",
              promptCacheKey: name,
            }).snapshot,
          },
        },
        {
          type: "response_item",
          item: {
            ...response(turnId, name).item,
            id: `input_${name}`,
          },
        },
        { type: "token_count", turnId, activeContextTokens: 12 },
        terminal(turnId),
      ]
    }
    await createPersistentThread(store, metadata(rootId))
    await store.appendItems(rootId, [...turn("first"), ...turn("second")])
    const childPrepared = await store.prepareFork({
      sourceThreadId: rootId,
      boundary: { type: "latest" },
    })
    await store.createFork({
      prepared: childPrepared,
      target: metadata(childId, { parentThreadId: rootId }),
    })
    await store.appendItems(childId, turn("child"))
    const leafPrepared = await store.prepareFork({
      sourceThreadId: childId,
      boundary: { type: "latest" },
    })
    await store.createFork({
      prepared: leafPrepared,
      target: metadata(leafId, { parentThreadId: childId }),
    })
    // A leaf without local prompts still pages all its inherited generations.
    const inherited = await store.readDisplayWindow(leafId)
    expect(inherited?.records.map((record) => record.seq)).toEqual([
      11, 12, 13, 14, 15,
    ])
    await store.appendItems(leafId, turn("leaf"))
    await store.appendItems(rootId, turn("outside_root_cutoff"))
    await store.appendItems(childId, turn("outside_child_cutoff"))
    await Promise.all(
      [rootId, childId, leafId].map((id) => store.shutdownThread(id)),
    )

    const pages = []
    let page = await store.readDisplayWindow(leafId)
    while (page !== undefined) {
      pages.unshift(page)
      if (!page.hasEarlier) break
      const before = page.records[0]?.seq
      expect(before).toBeDefined()
      page = await store.readDisplayWindow(leafId, before)
    }
    expect(
      pages.map((window) => window.records.map((record) => record.seq)),
    ).toEqual([
      [1, 2, 3, 4, 5],
      [6, 7, 8, 9, 10],
      [11, 12, 13, 14, 15],
      [16, 17, 18, 19, 20],
    ])
    expect(pages.map((window) => window.endSeq)).toEqual([20, 20, 20, 20])
    const full = await store.readThread(leafId)
    expect(pages.flatMap((window) => window.records)).toEqual(
      full?.rollout.filter((record) => record.item.type !== "session_meta"),
    )
  })

  it("retains full tool results and rebuilds their captured history budget on resume", async () => {
    const { root, store } = await createStore()
    const id = "thread_tool_history"
    await createPersistentThread(store, metadata(id))
    const result: ResponseItemEnvelope = {
      id: "result",
      turnId: "turn",
      createdAt: "2026-10-07T00:00:00Z",
      historyOutputBudget: { maxBytes: 64, maxLines: 4 },
      toolContentBlockCount: 1,
      item: {
        role: "tool",
        toolCallId: "read",
        content: [
          { type: "text", text: "complete file" },
          { type: "text", text: "hook context\n".repeat(100) },
        ],
        fileObservations: [
          { path: "source.ts", kind: "whole_file_read", complete: true },
        ],
      },
    }
    const append = await store.appendItems(id, [
      { type: "response_item", item: result },
    ])
    expect(append.throughSeq).toBe(2)
    const stored = await store.readThread(id)
    expect(append.records).toEqual(stored?.rollout.slice(1))
    expect(append.records[0]?.item).toEqual({
      type: "response_item",
      item: result,
    })
    const live = new ContextManager()
    live.record([result])
    await store.shutdownThread(id)
    const reopened = await openTestSqliteThreadStore(root)
    const restored = await reopened.resumeThread(id)
    if (restored === undefined) throw new Error("Missing tool history")
    expect(restored.rollout[1]?.item).toEqual({
      type: "response_item",
      item: result,
    })
    const history = ContextManager.fromStoredThread(restored).snapshot().history
    expect(history).toEqual(live.snapshot().history)
    expect(history[0]?.item).toMatchObject({
      fileObservations: [
        { path: "source.ts", kind: "whole_file_read", complete: true },
      ],
      content: [
        { type: "text", text: "complete file" },
        { type: "text", text: expect.stringContaining("[Output truncated.]") },
      ],
    })
    await reopened.shutdownThread(id)
  })

  it("round-trips canonical image/text/image content through reload and checkpoint replacement", async () => {
    const { root, store } = await createStore()
    const id = "thread_ordered_content"
    await createPersistentThread(store, metadata(id))
    const assets = createStoreAssets(root, store)
    const firstBytes = pngBytes()
    const secondBytes = Buffer.from(
      "ffd8ffc00011080001000103011100021100031100ffd9",
      "hex",
    )
    const drafts = await assets.importAttachmentBytes(id, "ordered", [
      { name: "first.png", data: firstBytes },
      { name: "second.jpg", data: secondBytes },
    ])
    const { attachments } = await assets.promoteAttachments(
      id,
      "ordered",
      drafts,
    )
    await assets.discardDraftAttachments(drafts)
    const images = attachments.map((attachment) => {
      if (attachment.mediaType === "application/pdf")
        throw new Error("Expected an image")
      return { type: "image" as const, ...attachment }
    })
    expect(images.map((image) => image.mediaType)).toEqual([
      "image/png",
      "image/jpeg",
    ])
    const firstImage = images[0]
    const secondImage = images[1]
    if (firstImage === undefined || secondImage === undefined)
      throw new Error("Missing ordered images")
    const item: ResponseItemEnvelope = {
      id: "ordered_user",
      turnId: "turn_ordered",
      createdAt: "2026-09-07T00:00:00Z",
      item: {
        role: "user",
        content: [
          firstImage,
          { type: "text", text: "between images" },
          secondImage,
        ],
      },
    }
    await store.appendItems(id, [
      { type: "response_item", item },
      {
        type: "compacted",
        turnId: "turn_ordered",
        summary: "checkpoint",
        replacement: [item],
      },
    ])
    await store.shutdownThread(id)
    const reopened = await openTestSqliteThreadStore(root)
    const restored = await reopened.resumeThread(id)
    expect(
      restored && ContextManager.fromStoredThread(restored).snapshot().history,
    ).toEqual([item])
    const reopenedAssets = createStoreAssets(root, reopened)
    expect(await reopenedAssets.read(firstImage.file)).toEqual(firstBytes)
    expect(await reopenedAssets.read(secondImage.file)).toEqual(secondBytes)
    expect(requireStoredAssetSource(firstImage.file).rolloutId).toBe(id)
    expect(requireStoredAssetSource(secondImage.file).rolloutId).toBe(id)
    await reopened.shutdownThread(id)
  })

  it("creates child agents with their existing durable rollout lifecycle", async () => {
    const { store } = await createStore()
    const id = "thread_child_agent"
    await store.createThread(metadata(id, { parentThreadId: "thread_parent" }))
    expect(await store.listThreadIds()).toEqual([id])
    await store.shutdownThread(id)
    expect((await store.readThread(id))?.rollout).toHaveLength(1)
  })

  it("keeps an ordinary root live without publishing idle history", async () => {
    const { store } = await createStore()
    const id = "thread_staged"
    const created = await store.createThread(metadata(id))
    expect(created.rollout.map((entry) => entry.item.type)).toEqual([
      "session_meta",
    ])
    await store.appendItems(id, [response("turn_seed", "seed")])
    await store.persistThread(id, "standard")
    await store.flushThread(id)
    expect((await store.readThread(id))?.rollout).toHaveLength(1)
    expect(await store.listThreadIds()).toEqual([])
    expect((await store.listThreads()).threads).toEqual([])
    expect(
      (await store.searchThreads({ searchTerm: "seed", limit: 10 })).matches,
    ).toEqual([])
    await store.shutdownThread(id)
    expect(await store.readThread(id)).toBeUndefined()
    expect(await store.listThreadIds()).toEqual([])
  })

  it("publishes complete staged history at the first turn barrier", async () => {
    const { root, store } = await createStore()
    const id = "thread_first_turn"
    await store.createThread(metadata(id))
    await store.appendItems(id, [response("turn_seed", "seed")])
    await store.appendItems(id, [
      {
        type: "response_item",
        item: {
          id: "item_user",
          turnId: "turn_first",
          createdAt: new Date().toISOString(),
          item: { role: "user", content: [{ type: "text", text: "hello" }] },
        },
      },
      {
        type: "turn_started",
        turnId: "turn_first",
        inputItemId: "item_user",
        requestFingerprint: "fingerprint",
      },
    ])
    await store.persistThread(id, "turn_start")
    expect((await store.readThread(id))?.rollout.map(({ seq }) => seq)).toEqual(
      [0, 1, 2, 3],
    )
    expect(await store.listThreadIds()).toEqual([id])
    const reopened = await openTestSqliteThreadStore(root)
    expect(
      (await reopened.readThread(id))?.rollout.map(({ item }) => item.type),
    ).toEqual([
      "session_meta",
      "response_item",
      "response_item",
      "turn_started",
    ])
    await reopened.close()
  })

  it("retains staged image assets through materialization and removes them on idle discard", async () => {
    const { root, store } = await createStore()
    const assets = createStoreAssets(root, store)
    const bytes = pngBytes()
    const imagePath = join(root, "source-image.png")
    await writeFile(imagePath, bytes)
    const id = "thread_images"
    await store.createThread(metadata(id))
    const [fromBytes] = await assets.importAttachmentBytes(id, "bytes", [
      { name: "image.png", data: bytes },
    ])
    const [fromPath] = await assets.importAttachmentPaths(id, "path", [
      imagePath,
    ])
    if (fromBytes === undefined || fromPath === undefined)
      throw new Error("Missing staged image attachment.")
    expect(await assets.read(fromBytes.file)).toEqual(bytes)
    expect(await assets.read(fromPath.file)).toEqual(bytes)
    expect(await store.listThreadIds()).toEqual([])
    await expect(SqliteThreadStore.open(root)).rejects.toThrow("Runtime lock")
    expect(await assets.read(fromBytes.file)).toEqual(bytes)
    await store.persistThread(id, "turn_start")
    expect(await assets.read(fromBytes.file)).toEqual(bytes)
    expect(await assets.read(fromPath.file)).toEqual(bytes)
    await store.shutdownThread(id)
    const idle = "thread_idle_image"
    await store.createThread(metadata(idle))
    const [discarded] = await assets.importAttachmentBytes(idle, "draft", [
      { name: "image.png", data: bytes },
    ])
    if (discarded === undefined)
      throw new Error("Missing idle image attachment.")
    await store.discardThread(idle)
    await expect(assets.read(discarded.file)).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(access(join(root, "files", idle))).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("shares staged shutdown until admitted asset mutations finish", async () => {
    const { store } = await createStore()
    const id = "staged_discard"
    await store.createThread(metadata(id))
    const entered = deferred<void>()
    const finish = deferred<void>()
    const mutation = store.withRolloutAssetMutation(id, async () => {
      entered.resolve()
      await finish.promise
    })
    await entered.promise
    const first = store.shutdownThread(id)
    try {
      expect(store.shutdownThread(id)).toBe(first)
      await expect(store.createThread(metadata(id))).rejects.toThrow("exists")
    } finally {
      finish.resolve()
      await mutation
      await first
    }
    expect(await store.readThread(id)).toBeUndefined()
    expect((await store.createThread(metadata(id))).metadata.id).toBe(id)
  })

  it("keeps staged presentation in memory until the first turn and persists it across restart", async () => {
    const root = await createRoot()
    const store = await createTestSessionStorage({ root })
    const id = "thread_staged_sidebar"
    await store.createThread(metadata(id))
    await store.sidebar.update({
      type: "session",
      sessionId: id,
      title: "Renamed draft",
      archived: true,
      sectionId: "pinned",
    })
    expect(await store.sidebar.presentation(id)).toEqual({
      title: "Renamed draft",
      archived: true,
      sectionId: "pinned",
      sectionPosition: expect.any(Number),
    })
    expect((await store.sidebar.read()).entries[id]).toMatchObject({
      title: "Renamed draft",
      sectionId: "pinned",
    })
    await expect(
      access(join(root, "session-sidebar.json")),
    ).rejects.toMatchObject({
      code: "ENOENT",
    })
    expect(
      (await store.sidebar.listSessions({ archived: true })).threads,
    ).toEqual([])
    expect(
      (
        await store.sidebar.searchSessions({
          archived: true,
          searchTerm: "Renamed draft",
          limit: 10,
        })
      ).matches,
    ).toEqual([])
    await store.persistThread(id, "turn_start")
    await store.shutdownThread(id)
    const reopened = await createTestSessionStorage({ root })
    expect(await reopened.sidebar.presentation(id)).toEqual({
      title: "Renamed draft",
      archived: true,
      sectionId: "pinned",
      sectionPosition: expect.any(Number),
    })
    expect(
      (await reopened.sidebar.listSessions({ archived: true })).threads[0],
    ).toMatchObject({ id, title: "Renamed draft", sectionId: "pinned" })
  })

  it("durably acknowledges an idle agent message before its append resolves", async () => {
    const { root, store } = await createStore()
    const id = "thread_idle_agent_message"
    await store.createThread(metadata(id))
    const item: RolloutItem = {
      type: "agent_message",
      messageId: "agent_input",
      item: {
        id: "agent_input",
        turnId: "turn_agent",
        createdAt: new Date().toISOString(),
        item: { role: "user", content: [{ type: "text", text: "go" }] },
      },
    }
    expect(await store.appendItems(id, [item])).toMatchObject({
      throughSeq: 2,
      records: [{ seq: 1, item }],
    })
    const reopened = await openTestSqliteThreadStore(root)
    expect((await reopened.readThread(id))?.rollout[1]?.item).toEqual(item)
    await reopened.close()
  })

  it("preserves the session-owned Git identity across restart", async () => {
    const { root, store } = await createStore()
    const threadId = "thread_git_identity"
    await createPersistentThread(
      store,
      metadata(threadId, {
        gitInfo: {
          sha: "0123456789abcdef",
          branch: "feat/session-context",
          originUrl: "https://github.com/example/project.git",
        },
      }),
    )
    await store.shutdownThread(threadId)

    const reopened = await openTestSqliteThreadStore(root)
    expect((await reopened.resumeThread(threadId))?.metadata.gitInfo).toEqual({
      sha: "0123456789abcdef",
      branch: "feat/session-context",
      originUrl: "https://github.com/example/project.git",
    })
    await reopened.shutdownThread(threadId)
  })

  it("reopens a provider rejection with its selected reason and no raw response payload", async () => {
    const { root, store } = await createStore()
    const threadId = "thread_provider_rejection"
    const reason =
      "messages.2: tool_use ids must have tool_result blocks in the next message: call_read"
    const transport = createAnthropicTurnTransport({
      apiKey: "unused-test-key",
      model: "kimi-test",
      client: new Anthropic({
        apiKey: "unused-test-key",
        maxRetries: 0,
        fetch: async () =>
          new Response(
            JSON.stringify({
              type: "error",
              error: { type: "invalid_request_error", message: reason },
              privatePayload: "must-not-persist",
            }),
            {
              status: 400,
              headers: {
                "content-type": "application/json",
                "request-id": "request_test",
                "x-private-header": "must-not-persist",
              },
            },
          ),
      }),
    })
    const events: ModelStreamEvent[] = []
    try {
      for await (const event of transport.stream({
        target: {
          provider: "kimi-code",
          model: "kimi-test",
          instructionProfileId: "anthropic",
        },
        system: [],
        messages: [{ role: "user", content: [{ type: "text", text: "test" }] }],
        tools: [],
        toolWireProtocol: "eager",
      }))
        events.push(event)
    } finally {
      await transport.close()
    }
    const event = events.find((event) => event.type === "failure")
    if (event?.type !== "failure") throw new Error("Missing model failure")
    const error = kernelErrorFromUnknown(
      new ModelFailureError(event.failure, { cause: event.cause }),
    )
    await createPersistentThread(store, metadata(threadId))
    await store.appendItems(threadId, [
      {
        type: "turn_completed",
        turnId: "turn_failed",
        outcome: "failed",
        error,
      },
    ])
    await store.shutdownThread(threadId)
    const reopened = await openTestSqliteThreadStore(root)
    const recovered = await reopened.resumeThread(threadId)
    const completed = recovered?.rollout.at(-1)?.item
    expect(completed).toMatchObject({
      type: "turn_completed",
      outcome: "failed",
      error: {
        message: expect.stringContaining(reason),
        code: "model.invalid_request",
        details: {
          status: 400,
          providerCode: "invalid_request_error",
          providerRequestId: "request_test",
          providerDetails: { providerMessage: reason },
        },
      },
    })
    expect(JSON.stringify(completed)).not.toContain("must-not-persist")
    expect(JSON.stringify(completed)).not.toContain("unused-test-key")
    await reopened.shutdownThread(threadId)
  })

  it("reopens structured Turn failures with nested diagnostic details", async () => {
    const { root, store } = await createStore()
    const threadId = "thread_structured_failure"
    const completed: RolloutItem = {
      type: "turn_completed",
      turnId: "turn_failed",
      outcome: "failed",
      error: {
        message: "The model response stream disconnected before completion.",
        code: "model.stream_disconnected",
        details: {
          provider: "grok",
          attempt: 2,
          transport: { wireApi: "openai_responses", causeCode: "EPIPE" },
        },
      },
    }
    await createPersistentThread(store, metadata(threadId))
    await store.appendItems(threadId, [completed])
    await store.shutdownThread(threadId)

    const reopened = await openTestSqliteThreadStore(root)
    const recovered = await reopened.resumeThread(threadId)

    expect(recovered?.rollout.at(-1)?.item).toEqual(completed)
    await reopened.shutdownThread(threadId)
  })

  it("restores latest context usage and invalidates it when history is replaced", async () => {
    const { store } = await createStore()
    await createPersistentThread(store, metadata("thread_tokens"))
    await store.appendItems("thread_tokens", [
      { type: "token_count", turnId: "turn_one", activeContextTokens: 500 },
      { type: "token_count", turnId: "turn_one", activeContextTokens: 900 },
    ])
    await store.shutdownThread("thread_tokens")
    const before = await store.resumeThread("thread_tokens")
    if (before === undefined) throw new Error("missing stored thread")
    expect(
      ContextManager.fromStoredThread(before).snapshot().activeContextTokens,
    ).toBe(900)
    await store.appendItems("thread_tokens", [
      {
        type: "compacted",
        turnId: "turn_two",
        replacement: [],
        summary: "checkpoint",
      },
    ])
    await store.shutdownThread("thread_tokens")
    const replaced = await store.resumeThread("thread_tokens")
    if (replaced === undefined) throw new Error("missing stored thread")
    expect(
      ContextManager.fromStoredThread(replaced).snapshot().activeContextTokens,
    ).toBeUndefined()
    await store.appendItems("thread_tokens", [
      { type: "token_count", turnId: "turn_two", activeContextTokens: 0 },
    ])
    await store.shutdownThread("thread_tokens")
    const after = await store.readThread("thread_tokens")
    if (after === undefined) throw new Error("missing stored thread")
    expect(
      ContextManager.fromStoredThread(after).snapshot().activeContextTokens,
    ).toBe(0)
  })

  it("persists the sampled window capacity on token_count records", async () => {
    const { store } = await createStore()
    await createPersistentThread(store, metadata("thread_capacity"))
    await store.appendItems("thread_capacity", [
      {
        type: "token_count",
        turnId: "turn_one",
        activeContextTokens: 900,
        provider: "kimi-code",
        model: "k3",
        capacityTokens: 258_000,
      },
    ])
    const stored = await store.readThread("thread_capacity")
    if (stored === undefined) throw new Error("missing stored thread")
    expect(stored.rollout.at(-1)?.item).toEqual({
      type: "token_count",
      turnId: "turn_one",
      activeContextTokens: 900,
      provider: "kimi-code",
      model: "k3",
      capacityTokens: 258_000,
    })
    await store.shutdownThread("thread_capacity")
  })

  it("restores and replaces the auto-compaction prefill estimate", async () => {
    const { store } = await createStore()
    await createPersistentThread(store, metadata("thread_prefill"))
    await store.appendItems("thread_prefill", [
      {
        type: "token_count",
        turnId: "turn_one",
        activeContextTokens: 900,
        autoCompactPrefillTokens: 800,
        autoCompactPrefillEstimated: true,
      },
      {
        type: "token_count",
        turnId: "turn_one",
        activeContextTokens: 950,
        autoCompactPrefillTokens: 820,
      },
    ])
    await store.shutdownThread("thread_prefill")
    const stored = await store.resumeThread("thread_prefill")
    if (stored === undefined) throw new Error("missing stored prefill")
    expect(ContextManager.fromStoredThread(stored).snapshot()).toMatchObject({
      activeContextTokens: 950,
      autoCompactPrefillTokens: 820,
    })
    expect(
      ContextManager.fromStoredThread(stored).snapshot()
        .autoCompactPrefillEstimated,
    ).toBeUndefined()
    await store.shutdownThread("thread_prefill")
  })

  it.each([
    "sqlite",
    "memory",
  ] as const)("persists ordered rollout items and resumes a single live writer (%s)", async (adapter) => {
    const store =
      adapter === "sqlite"
        ? (await createStore()).store
        : new MemoryThreadStore()
    await createPersistentThread(store, metadata("thread_root"))
    await Promise.all([
      store.appendItems("thread_root", [response("turn_one", "one")]),
      store.appendItems("thread_root", [terminal("turn_one")]),
      store.appendItems("thread_root", [response("turn_two", "two")]),
    ])
    await store.persistThread("thread_root", "turn_start")
    await store.shutdownThread("thread_root")

    const resumed = await store.resumeThread("thread_root")
    expect(resumed?.rollout.map((entry) => entry.item.type)).toEqual([
      "session_meta",
      "response_item",
      "turn_completed",
      "response_item",
    ])
    await expect(store.resumeThread("thread_root")).rejects.toThrow(
      "live writer",
    )

    await store.appendItems("thread_root", [terminal("turn_two")])
    await store.shutdownThread("thread_root")
    expect(
      (await store.readThread("thread_root"))?.rollout.map(
        (entry) => entry.seq,
      ),
    ).toEqual([0, 1, 2, 3, 4])
  })

  it("round-trips full world-state markers and completed host items", async () => {
    const { store } = await createStore()
    await createPersistentThread(store, metadata("thread_current_rollout"))
    await store.appendItems("thread_current_rollout", [
      {
        type: "world_state",
        turnId: "turn_one",
        full: true,
        state: { environment: { cwd: "/workspace" } },
      },
      {
        type: "item_completed",
        turnId: "turn_one",
        item: {
          type: "agent_message",
          itemId: "message_one",
          content: [{ type: "text", text: "done" }],
        },
      },
    ])
    await store.shutdownThread("thread_current_rollout")

    const resumed = await store.resumeThread("thread_current_rollout")
    expect(resumed?.rollout.slice(-2).map((entry) => entry.item)).toEqual([
      {
        type: "world_state",
        turnId: "turn_one",
        full: true,
        state: { environment: { cwd: "/workspace" } },
      },
      {
        type: "item_completed",
        turnId: "turn_one",
        item: {
          type: "agent_message",
          itemId: "message_one",
          content: [{ type: "text", text: "done" }],
        },
      },
    ])
    await store.shutdownThread("thread_current_rollout")
  })

  it("rejects forged lineage fields on an empty-history fork target", async () => {
    const root = await createRoot()
    const store = await openTestSqliteThreadStore(root)
    await createPersistentThread(store, metadata("thread_empty_source"))
    const prepared = await store.prepareFork({
      sourceThreadId: "thread_empty_source",
      boundary: { type: "latest" },
    })
    expect(prepared.historyPosition).toBeUndefined()
    const forged: ThreadMetadata = {
      ...metadata("thread_forged_child"),
      rolloutId: "rollout_forged_child",
      historyBase: {
        rolloutId: "rollout_unreserved",
        endSeqExclusive: 2,
      },
    }

    await expect(
      store.createFork({ prepared, target: forged }),
    ).rejects.toThrow("cannot provide physical rollout or inherited history")
    await store.releasePreparedFork(prepared)
    await store.shutdownThread("thread_empty_source")
    await store.close()
  })

  it("rejects inherited history and physical identity outside the fork protocol", async () => {
    const { root, store } = await createStore()
    const forged: ThreadMetadata = {
      ...metadata("thread_forged"),
      rolloutId: "rollout_forged",
      historyBase: {
        rolloutId: "rollout_source",
        endSeqExclusive: 2,
      },
    }
    await expect(createPersistentThread(store, forged)).rejects.toThrow(
      "cannot provide physical rollout or inherited history",
    )
    await expect(
      access(join(root, "threads", "thread_forged.json")),
    ).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("counts retained physical usage once after deleting the original conversation and reopening the store", async () => {
    const { root, store } = await createStore()
    await createPersistentThread(store, metadata("usage_source"))
    await store.appendItems("usage_source", [
      {
        type: "turn_completed",
        turnId: "source_turn",
        outcome: "completed",
        usage: { inputTokens: 100, outputTokens: 20 },
      },
    ])
    const prepared = await store.prepareFork({
      sourceThreadId: "usage_source",
      boundary: { type: "latest" },
    })
    await store.createFork({
      prepared,
      target: metadata("usage_child", { parentThreadId: "usage_source" }),
    })
    await store.appendItems("usage_child", [
      {
        type: "turn_completed",
        turnId: "child_turn",
        outcome: "completed",
        usage: { inputTokens: 40, outputTokens: 10 },
      },
    ])
    await store.flushThread("usage_child")
    const before = await store.readRawUsageRecords()
    expect(before.turns).toHaveLength(2)
    expect(before.turns).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          threadId: "usage_child",
          inputTokens: 40,
          outputTokens: 10,
        }),
        expect.objectContaining({
          threadId: "usage_source",
          inputTokens: 100,
          outputTokens: 20,
        }),
      ]),
    )
    await store.shutdownThread("usage_source")
    await store.deleteThread("usage_source")
    const after = await store.readRawUsageRecords()
    expect(after.turns).toEqual(
      before.turns.map((row) => ({ ...row, threadId: "usage_child" })),
    )
    expect(after.threads.map((row) => row.threadId)).toEqual(["usage_child"])
    await store.shutdownThread("usage_child")
    // A stale derived-cache version must rebuild from the same retained records.
    const reopened = await openTestSqliteThreadStore(root)
    expect(await reopened.readRawUsageRecords()).toEqual(after)
    expect(after.unavailableThreads).toBeUndefined()
  })

  it("retains inherited media after source deletion and removes it only after the last referencing thread", async () => {
    const { root, store } = await createStore()
    await createPersistentThread(store, metadata("thread_source"))
    const assets = createStoreAssets(root, store)
    const saved = await assets.saveToolFile(
      "thread_source",
      "read_image",
      "screen.png",
      pngBytes(),
    )
    const media: RolloutItem = {
      type: "response_item",
      item: {
        id: "tool_image",
        turnId: "turn_one",
        createdAt: "2026-09-07T00:00:00Z",
        item: {
          role: "tool",
          toolCallId: "read_image",
          content: [
            { type: "text", text: "saved image" },
            {
              type: "image",
              mediaType: "image/png",
              file: saved.reference,
              sizeBytes: pngBytes().byteLength,
            },
          ],
        },
      },
    }
    await store.appendItems("thread_source", [
      response("turn_one", "one"),
      media,
      terminal("turn_one"),
    ])
    for (const child of ["thread_child", "thread_sibling"]) {
      const prepared = await store.prepareFork({
        sourceThreadId: "thread_source",
        boundary: { type: "latest" },
      })
      await store.createFork({
        prepared,
        target: metadata(child, { parentThreadId: "thread_source" }),
      })
      await store.shutdownThread(child)
    }
    await store.shutdownThread("thread_source")
    await store.deleteThread("thread_source")
    expect(await store.readThread("thread_source")).toBeUndefined()

    const reopened = await openTestSqliteThreadStore(root)
    const surviving = await reopened.readThread("thread_child")
    expect(surviving?.rollout.map((entry) => entry.item)).toContainEqual(media)
    expect(
      surviving &&
        ContextManager.fromStoredThread(surviving)
          .snapshot()
          .history.map((entry) => entry.item),
    ).toContainEqual(media.item.item)
    expect(
      await createStoreAssets(root, reopened).read(saved.reference),
    ).toEqual(pngBytes())
    await reopened.deleteThread("thread_child")
    expect(await assets.read(saved.reference)).toEqual(pngBytes())
    expect(
      (await reopened.readThread("thread_sibling"))?.rollout.map(
        (entry) => entry.item,
      ),
    ).toContainEqual(media)
    await reopened.deleteThread("thread_sibling")
    await expect(
      access(join(root, "files", "thread_source")),
    ).rejects.toMatchObject({ code: "ENOENT" })
    await expect(assets.read(saved.reference)).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("serializes asset creation with deletion and cannot revive a bundle", async () => {
    const root = await createRoot()
    const store = await openTestSqliteThreadStore(root)
    const rolloutId = "thread_asset_race"
    await createPersistentThread(store, metadata(rolloutId))
    await store.shutdownThread(rolloutId)
    const entered = deferred<void>()
    const release = deferred<void>()
    const assets = createRolloutAssets(root, {
      withMutationLease: (candidate, mutate) =>
        store.withRolloutAssetMutation(candidate, async () => {
          entered.resolve()
          await release.promise
          return mutate()
        }),
    })

    const preparing = assets.saveToolFile(
      rolloutId,
      "call_race",
      "stdout.log",
      new Uint8Array(),
    )
    await entered.promise
    const deleting = store.deleteThread(rolloutId)
    release.resolve()
    const prepared = await preparing
    await deleting

    await expect(assets.read(prepared.reference)).rejects.toMatchObject({
      code: "ENOENT",
    })
    await expect(
      assets.saveToolFile(
        rolloutId,
        "call_after_delete",
        "stdout.log",
        new Uint8Array(),
      ),
    ).rejects.toMatchObject({ code: YakitoriErrorCode.NotFound })
    await expect(access(join(root, "files", rolloutId))).rejects.toMatchObject({
      code: "ENOENT",
    })
    await store.close()
  })

  it("holds and releases a source deletion reservation around fork preparation", async () => {
    const { store } = await createStore()
    await createPersistentThread(store, metadata("thread_source"))
    await store.shutdownThread("thread_source")
    const prepared = await store.prepareFork({
      sourceThreadId: "thread_source",
      boundary: { type: "latest" },
    })

    await expect(store.deleteThread("thread_source")).rejects.toThrow(
      "active fork reservation",
    )
    await store.releasePreparedFork(prepared)
    await store.deleteThread("thread_source")
    expect(await store.readThread("thread_source")).toBeUndefined()
  })

  it("prepares bounded model context after compaction replacement", async () => {
    const root = await createRoot()
    const store = await openTestSqliteThreadStore(root)
    await createPersistentThread(store, metadata("thread_source"))
    const replacement = response("turn_summary", "summary")
    const later = response("turn_later", "later")
    await store.appendItems("thread_source", [
      response("turn_old", "old"),
      {
        type: "compacted",
        turnId: "turn_old",
        replacement: [replacement.item],
        summary: "summary",
      },
      later,
    ])

    const prepared = await store.prepareFork({
      sourceThreadId: "thread_source",
      boundary: { type: "latest" },
    })
    expect(prepared.modelContext.map((item) => item.turnId)).toEqual([
      "turn_summary",
      "turn_later",
    ])
    await store.releasePreparedFork(prepared)
    await store.shutdownThread("thread_source")
    await store.close()
  })

  it("resolves multi-generation lineage using physical history positions", async () => {
    const { store } = await createStore()
    await createPersistentThread(store, metadata("thread_root"))
    await store.appendItems("thread_root", [
      response("turn_root", "root"),
      terminal("turn_root"),
    ])
    const childPrepared = await store.prepareFork({
      sourceThreadId: "thread_root",
      boundary: { type: "latest" },
    })
    await store.createFork({
      prepared: childPrepared,
      target: metadata("thread_child", { parentThreadId: "thread_root" }),
    })
    await store.appendItems("thread_child", [
      response("turn_child", "child"),
      terminal("turn_child"),
    ])
    const grandchildPrepared = await store.prepareFork({
      sourceThreadId: "thread_child",
      boundary: { type: "latest" },
    })
    const grandchild = await store.createFork({
      prepared: grandchildPrepared,
      target: metadata("thread_grandchild", {
        parentThreadId: "thread_child",
      }),
    })

    expect(grandchild.thread.metadata.historyBase).toEqual({
      rolloutId: "thread_child",
      endSeqExclusive: 5,
    })
    expect(
      grandchild.thread.rollout.flatMap((entry) =>
        entry.item.type === "response_item" ? [entry.item.item.turnId] : [],
      ),
    ).toEqual(["turn_root", "turn_child"])

    await store.shutdownThread("thread_grandchild")
    await store.shutdownThread("thread_child")
    await store.shutdownThread("thread_root")
    await store.deleteThread("thread_root")
    await store.deleteThread("thread_child")
    expect(
      (await store.readThread("thread_grandchild"))?.rollout.flatMap((entry) =>
        entry.item.type === "response_item" ? [entry.item.item.turnId] : [],
      ),
    ).toEqual(["turn_root", "turn_child"])
  })

  it("preserves completion metadata and indexes a continued answer across append and restart", async () => {
    const { root, store } = await createStore()
    const threadId = "thread_continued_answer"
    await createPersistentThread(store, metadata(threadId))
    const assistant = (id: string, text: string): RolloutItem => ({
      type: "response_item",
      item: {
        id,
        turnId: "turn_chain",
        createdAt: "2026-10-02T00:00:00.000Z",
        item: { role: "assistant", content: [{ type: "text", text }] },
      },
    })
    await store.appendItems(threadId, [assistant("piece_one", "**Con")])
    await store.appendItems(threadId, [
      assistant("piece_two", "tinuation**"),
      {
        type: "turn_completed",
        turnId: "turn_chain",
        outcome: "completed",
        completion: {
          reason: "truncated",
          answerItemIds: ["piece_one", "piece_two"],
        },
      },
    ])
    const expected = {
      occurrences: [
        {
          turnId: "turn_chain",
          itemId: "piece_two",
          snippet: "Continuation",
          snippetMatchRange: { start: 0, end: 12 },
        },
      ],
    }
    await expect(
      store.searchThreadOccurrences({
        threadId,
        searchTerm: "Continuation",
        limit: 10,
      }),
    ).resolves.toMatchObject(expected)
    await store.shutdownThread(threadId)
    const restarted = await openTestSqliteThreadStore(root)
    expect(
      (await restarted.readThread(threadId))?.rollout.at(-1)?.item,
    ).toMatchObject({
      outcome: "completed",
      completion: {
        reason: "truncated",
        answerItemIds: ["piece_one", "piece_two"],
      },
    })
    await expect(
      restarted.searchThreadOccurrences({
        threadId,
        searchTerm: "Continuation",
        limit: 10,
      }),
    ).resolves.toMatchObject(expected)
  })

  it("does not delete an existing target when fork creation collides", async () => {
    const { store } = await createStore()
    await createPersistentThread(store, metadata("thread_source"))
    await createPersistentThread(store, metadata("thread_target"))
    const prepared = await store.prepareFork({
      sourceThreadId: "thread_source",
      boundary: { type: "latest" },
    })

    await expect(
      store.createFork({ prepared, target: metadata("thread_target") }),
    ).rejects.toThrow()
    expect(await store.readThread("thread_target")).toBeDefined()
    await store.releasePreparedFork(prepared)
    await store.shutdownThread("thread_target")
    await store.shutdownThread("thread_source")
  })

  it("keeps every inherited generation bounded after source metadata deletion", async () => {
    const { store } = await createStore()
    await createPersistentThread(store, metadata("thread_source"))
    await store.appendItems("thread_source", [response("turn_root", "root")])
    for (const [source, target] of [
      ["thread_source", "thread_child"],
      ["thread_child", "thread_grandchild"],
    ] as const) {
      const prepared = await store.prepareFork({
        sourceThreadId: source,
        boundary: { type: "latest" },
      })
      await store.createFork({
        prepared,
        target: metadata(target, { parentThreadId: source }),
      })
      await store.appendItems(target, [response(`turn_${target}`, target)])
    }
    for (const id of ["thread_source", "thread_child", "thread_grandchild"]) {
      await store.shutdownThread(id)
    }
    for (const id of ["thread_source", "thread_child"]) {
      await store.resumeThread(id)
      await store.appendItems(id, [
        response("outside", "outside inherited prefix"),
      ])
      await store.shutdownThread(id)
      await store.deleteThread(id)
    }
    const stored = await store.resumeThread("thread_grandchild")
    expect(
      stored?.rollout.flatMap(({ item }) =>
        item.type === "response_item" ? [item.item.turnId] : [],
      ),
    ).toEqual(["turn_root", "turn_thread_child", "turn_thread_grandchild"])
    await store.shutdownThread("thread_grandchild")
  })
})

async function createStore() {
  const root = await createRoot()
  return { root, store: await openTestSqliteThreadStore(root) }
}

function createStoreAssets(root: string, store: SqliteThreadStore) {
  return createRolloutAssets(root, {
    withMutationLease: (rolloutId, mutate) =>
      store.withRolloutAssetMutation(rolloutId, mutate),
  })
}

function pngBytes(): Buffer {
  const bytes = Buffer.alloc(24)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes)
  bytes.writeUInt32BE(1, 16)
  bytes.writeUInt32BE(1, 20)
  return bytes
}

async function createPersistentThread(
  store: ThreadStore,
  input: CreateThreadMetadata,
) {
  const created = await store.createThread(input)
  await store.persistThread(created.metadata.id, "turn_start")
  return created
}

async function createRoot() {
  const root = await mkdtemp(join(tmpdir(), "yakitori-thread-store-"))
  roots.push(root)
  return root
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((accept) => {
    resolve = accept
  })
  return { promise, resolve }
}

function metadata(
  id: string,
  extra: Partial<CreateThreadMetadata> = {},
): CreateThreadMetadata {
  const now = new Date().toISOString()
  return {
    id,
    conversationId: id,
    createdAt: now,
    updatedAt: now,
    ...extra,
  }
}

function response(
  turnId: string,
  text: string,
): Extract<RolloutItem, { readonly type: "response_item" }> {
  const item: ResponseItemEnvelope = {
    id: `message_${turnId}`,
    turnId,
    createdAt: new Date().toISOString(),
    item: { role: "user", content: [{ type: "text", text }] },
  }
  return { type: "response_item", item }
}

function terminal(turnId: string): RolloutItem {
  return { type: "turn_completed", turnId, outcome: "completed" }
}
