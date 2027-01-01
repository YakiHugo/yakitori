import { createTestSessionStorage } from "../support/session-storage.ts"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { describe, expect, it, vi } from "vitest"
import { ThreadManager } from "../../src/core/thread-manager.ts"
import { PersistContext } from "../../src/core/thread-store.ts"
import { createUserInput } from "../../src/core/user-input.ts"
import { createSessionId } from "../../src/kernel/ids.ts"
import { RepeatedToolCalls } from "../../src/runtime/repeated-tool-calls.ts"
import { createThreadCollaboration } from "../../src/runtime/thread-collaboration.ts"
import { createToolRegistry } from "../../src/runtime/tools/registry.ts"
import { createThreadCollaborationTools } from "../../src/runtime/tools/thread-collaboration.ts"
import { canonicalToolName } from "../../src/runtime/tools/tool-name.ts"
import { createTurnProcessor } from "../../src/runtime/turn-processor.ts"
import {
  createFauxProvider,
  type FauxScriptedResponse,
} from "../support/faux-provider.ts"

async function fixture(
  script: readonly FauxScriptedResponse[],
  mode?: "super_agent",
) {
  const root = await mkdtemp(join(tmpdir(), "yakitori-thread-collaboration-"))
  const provider = createFauxProvider(script)
  const start = async () => {
    const store = await createTestSessionStorage({ root })
    const manager: ThreadManager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: provider.stream,
          toolRegistry: createToolRegistry(
            mode ? createThreadCollaborationTools() : [],
          ),
          ...(mode && {
            threadCollaboration: service,
            loadMateContext: async () => ({
              profile: {
                id: "mate-profile",
                revision: "revision",
                text: "Mate",
              },
              mode,
            }),
          }),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const service = createThreadCollaboration({
      navigation: store.sidebar,
      store,
      getThreadManager: () => manager,
    })
    return { store, manager, service }
  }
  const first = await start()
  const source = await first.manager.createThread({
    title: "Source",
    workingDirectory: process.cwd(),
    mateId: "mate",
    mateRevisionId: "revision",
  })
  await first.store.persistThread(source.id, PersistContext.TurnStart)
  const target = await first.manager.createThread({
    title: "Unrelated existing session",
    workingDirectory: process.cwd(),
    mateId: "mate",
    mateRevisionId: "revision",
  })
  await first.store.persistThread(target.id, PersistContext.TurnStart)
  return {
    ...first,
    root,
    source,
    target,
    provider,
    start,
    async cleanup() {
      await first.manager.shutdown()
      await rm(root, { recursive: true, force: true })
    },
  }
}

describe("independent session collaboration", () => {
  it("reads selected excerpts and structured tool errors and discovery results without omitting their semantics", async () => {
    const f = await fixture([])
    try {
      const selected = {
        role: "user" as const,
        content: [{ type: "text" as const, text: "Review this" }],
        contextAttachments: [
          {
            id: "selection",

            text: "Important selected paragraph",
            source: {
              kind: "message" as const,
              label: "Source",
              sessionId: "source",
              messageId: "original",
            },
          },
        ],
      }
      const toolResult = {
        role: "tool" as const,
        toolCallId: "discovery",
        content: [{ type: "text" as const, text: "tool error" }],
        isError: true,
        toolSearch: {
          tools: [
            {
              name: "discovered",
              description: "Found tool",
              inputSchema: { type: "object" },
            },
          ],
        },
      }
      await f.store.appendItems(
        f.target.id,
        [selected, toolResult].map((item, index) => ({
          type: "response_item" as const,
          item: {
            id: `semantic_${index}`,
            turnId: "semantic_turn",
            createdAt: "2026-10-11T00:00:00Z",
            item,
          },
        })),
      )
      await f.store.flushThread(f.target.id)
      const page = await f.service
        .bind(f.source.id)
        .read({ threadId: f.target.id, turnId: "semantic_turn" })
      if (!("items" in page)) throw new Error("Expected transcript")
      expect(page.truncated).toBe(false)
      expect(page.items.map((item) => JSON.parse(item.text))).toEqual([
        selected,
        toolResult,
      ])
    } finally {
      await f.cleanup()
    }
  })

  it("treats a fork as a new recipient while preserving readable source history", async () => {
    const f = await fixture([
      { content: [{ type: "text", text: "source result" }] },
      { content: [{ type: "text", text: "later user turn" }] },
      { content: [{ type: "text", text: "new fork result" }] },
      { content: [{ type: "text", text: "source continued after fork" }] },
    ])
    try {
      const control = f.service.bind(f.source.id)
      const request = {
        threadId: f.target.id,
        requestId: "same_id",
        message: "work",
      }
      const sent = await control.send(request)
      await control.wait([sent], 5_000)
      const later = await f.target.startIfIdle({
        content: createUserInput("fork before this"),
      })
      if (later.type !== "started") throw new Error("Expected later turn")
      await expect.poll(() => f.target.status).toBe("idle")
      const fork = await f.manager.forkThread({
        sourceThreadId: f.target.id,
        beforeTurnId: later.turnId,
      })
      expect(
        await control.wait([{ ...sent, threadId: fork.thread.id }], 0),
      ).toMatchObject({ results: [{ status: "not_found" }] })
      const history = await control.read({
        threadId: fork.thread.id,
        turnId: sent.turnId,
      })
      if (!("items" in history)) throw new Error("Expected transcript")
      expect(history.items.length).toBeGreaterThan(0)
      expect(
        history.items.every((item) => item.originThreadId === f.target.id),
      ).toBe(true)
      expect(JSON.stringify(history)).toContain("source result")
      const newSent = await control.send({
        ...request,
        threadId: fork.thread.id,
      })
      expect(newSent.delivery).toBe("started")
      expect(newSent.turnId).not.toBe(sent.turnId)
      expect(await control.wait([newSent], 5_000)).toMatchObject({
        results: [{ status: "completed", consumed: true }],
      })
      const sourceFollowup = await control.send({
        threadId: f.target.id,
        requestId: "source_followup",
        message: "Continue the original session",
      })
      expect(sourceFollowup.delivery).toBe("started")
      expect(await control.wait([sourceFollowup], 5_000)).toMatchObject({
        results: [{ status: "completed", consumed: true }],
      })
      expect(
        JSON.stringify(
          await control.read({
            threadId: f.target.id,
            turnId: sourceFollowup.turnId,
          }),
        ),
      ).toContain("source continued after fork")
      expect(f.provider.callCount).toBe(4)
    } finally {
      await f.cleanup()
    }
  })

  it("preserves a refusal result instead of presenting turn completion as task success", async () => {
    const f = await fixture([
      {
        stopReason: "content_filter",
        content: [{ type: "text", text: "Cannot perform this request." }],
      },
    ])
    try {
      const control = f.service.bind(f.source.id)
      const sent = await control.send({
        threadId: f.target.id,
        requestId: "refused",
        message: "work",
      })
      expect(await control.wait([sent], 5_000)).toMatchObject({
        results: [
          {
            status: "completed",
            consumed: true,
            completionReason: "refused",
            answerItemIds: [expect.any(String)],
          },
        ],
      })
    } finally {
      await f.cleanup()
    }
  })

  it("shares current and retained histories per recipient while preserving the requested result order", async () => {
    const f = await fixture([{ content: [{ type: "text", text: "done" }] }])
    try {
      const control = f.service.bind(f.source.id)
      const sent = await control.send({
        threadId: f.target.id,
        requestId: "accepted",
        message: "work",
      })
      await expect.poll(() => f.target.status).toBe("idle")
      const current = vi.spyOn(f.store, "readThread")
      const versions = vi.spyOn(f.store, "readThreadVersions")
      const { results } = await control.wait(
        [
          { ...sent, requestId: "before" },
          sent,
          { ...sent, requestId: "after" },
        ],
        0,
      )
      expect(
        results.map(({ requestId, status }) => [requestId, status]),
      ).toEqual([
        ["before", "not_found"],
        ["accepted", "completed"],
        ["after", "not_found"],
      ])
      expect(current).toHaveBeenCalledOnce()
      expect(versions).toHaveBeenCalledOnce()
    } finally {
      vi.restoreAllMocks()
      await f.cleanup()
    }
  })

  it("rechecks a stale history read when the target finishes during that read", async () => {
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>()
    const f = await fixture([
      {
        assertRequest: async () => {
          entered.resolve()
          await release.promise
        },
        content: [{ type: "text", text: "finished during read" }],
      },
    ])
    const readEntered = Promise.withResolvers<void>(),
      releaseRead = Promise.withResolvers<void>()
    try {
      const control = f.service.bind(f.source.id)
      const sent = await control.send({
        threadId: f.target.id,
        requestId: "stale",
        message: "work",
      })
      await entered.promise
      const originalRead = f.store.readThread.bind(f.store)
      vi.spyOn(f.store, "readThread").mockImplementationOnce(async (id) => {
        const stale = await originalRead(id)
        readEntered.resolve()
        await releaseRead.promise
        return stale
      })
      const waiting = control.wait([sent], 5_000)
      await readEntered.promise
      release.resolve()
      await expect.poll(() => f.target.status).toBe("idle")
      releaseRead.resolve()
      expect(await waiting).toMatchObject({
        reason: "completed",
        results: [{ status: "completed", consumed: true }],
      })
    } finally {
      release.resolve()
      releaseRead.resolve()
      vi.restoreAllMocks()
      await f.cleanup()
    }
  })

  it("honors list limits and prevents independent sends from bypassing subagent ownership", async () => {
    const f = await fixture([])
    try {
      const control = f.service.bind(f.source.id)
      const first = await control.list({ limit: 1 })
      expect(first.threads).toHaveLength(1)
      expect(first.truncated).toBe(true)
      if (first.nextCursor === undefined)
        throw new Error("Expected list cursor")
      const second = await control.list({ limit: 1, cursor: first.nextCursor })
      expect(second.threads).toHaveLength(1)
      expect(second.threads[0]?.threadId).not.toBe(first.threads[0]?.threadId)
      expect(second.truncated).toBe(false)
      const child = await f.manager.createThread({
        parentThreadId: f.target.id,
        conversationId: f.target.id,
        metadata: {
          agent: {
            version: 1,
            kind: "subagent",
            rootThreadId: f.target.id,
            parentThreadId: f.target.id,
            taskName: "child",
            path: "/root/child",
            agentType: "general",
            depth: 1,
          },
        },
      })
      await f.store.persistThread(child.id, PersistContext.TurnStart)
      await f.manager.closeThread(child.id)
      await expect(
        control.send({
          threadId: child.id,
          requestId: "bypass",
          message: "Do work",
        }),
      ).rejects.toMatchObject({ code: "target_is_subagent" })
      await expect(
        f.service.bind(child.id).send({
          threadId: f.target.id,
          requestId: "wake-parent",
          message: "Start another turn",
        }),
      ).rejects.toMatchObject({ code: "invalid_source" })
      expect(f.manager.getThread(child.id)).toBeUndefined()
      expect(f.provider.callCount).toBe(0)
    } finally {
      await f.cleanup()
    }
  })

  it("sends to an archived session without restoring it and replays the receipt after restart", async () => {
    const f = await fixture([
      { content: [{ type: "text", text: "archived session result" }] },
    ])
    let restarted: Awaited<ReturnType<typeof f.start>> | undefined
    try {
      await f.store.sidebar.update({
        type: "session",
        sessionId: f.target.id,
        archived: true,
      })
      await f.manager.closeThread(f.target.id)
      const control = f.service.bind(f.source.id)
      const request = {
        threadId: f.target.id,
        requestId: "archived_request",
        message: "Continue this independent task",
      }
      const sent = await control.send(request)
      expect(await control.wait([sent], 5_000)).toMatchObject({
        results: [{ status: "completed", consumed: true }],
      })
      expect(await f.store.sidebar.presentation(f.target.id)).toMatchObject({
        archived: true,
      })
      expect(
        (await control.list()).threads.map(({ threadId }) => threadId),
      ).not.toContain(f.target.id)
      expect(
        (await control.list({ archived: true })).threads.map(
          ({ threadId }) => threadId,
        ),
      ).toEqual([f.target.id])
      expect(
        JSON.stringify(await control.read({ threadId: f.target.id })),
      ).toContain("archived session result")

      await f.manager.shutdown()
      restarted = await f.start()
      const restored = restarted.service.bind(f.source.id)
      expect(await restored.send(request)).toMatchObject({
        ...sent,
        delivery: "replayed",
      })
      expect(
        await restarted.store.sidebar.presentation(f.target.id),
      ).toMatchObject({ archived: true })
      expect(f.provider.callCount).toBe(1)
    } finally {
      await restarted?.manager.shutdown()
      await f.cleanup()
    }
  })

  it("starts an unrelated root, tracks its exact result and replays durably after restart", async () => {
    const f = await fixture([
      { content: [{ type: "text", text: "independent result" }] },
      { content: [{ type: "text", text: "later unrelated answer" }] },
    ])
    let restarted: Awaited<ReturnType<typeof f.start>> | undefined
    try {
      const control = f.service.bind(f.source.id)
      const request = {
        threadId: f.target.id,
        requestId: "stable",
        message: "Find the answer",
      }
      const sent = await control.send(request)
      expect(sent).toMatchObject({
        accepted: true,
        threadId: f.target.id,
        delivery: "started",
      })
      const result = await control.wait([sent], 5_000)
      expect(result).toMatchObject({
        reason: "completed",
        results: [{ status: "completed", consumed: true }],
      })
      const stored = await f.store.readThread(f.target.id)
      expect(stored?.metadata.parentThreadId).toBeUndefined()
      expect(stored?.metadata.conversationId).toBe(f.target.id)
      expect(
        stored?.rollout.filter(
          ({ item }) => item.type === "thread_message_admitted",
        ),
      ).toHaveLength(1)
      const firstInput = f.provider.requests[0]?.messages.find((message) =>
        JSON.stringify(message).includes("Find the answer"),
      )
      expect(firstInput?.role).not.toBe("user")
      expect(JSON.stringify(firstInput)).toContain(f.source.id)
      const read = await control.read({
        threadId: f.target.id,
        turnId: sent.turnId,
      })
      expect(JSON.stringify(read)).toContain("independent result")
      await f.target.startIfIdle({
        content: createUserInput("later user question"),
      })
      await expect.poll(() => f.target.status).toBe("idle")
      expect(await control.wait([sent], 0)).toEqual(result)
      await f.manager.shutdown()
      restarted = await f.start()
      const restored = restarted.service.bind(f.source.id)
      expect(await restored.send(request)).toMatchObject({
        ...sent,
        delivery: "replayed",
      })
      expect(await restored.wait([sent], 0)).toEqual(result)
      expect(f.provider.callCount).toBe(2)
      await expect(
        restored.send({ ...request, message: "different payload" }),
      ).rejects.toMatchObject({ code: "request_conflict" })
      expect(
        (await restarted.store.readThread(f.target.id))?.rollout.filter(
          ({ item }) => item.type === "thread_message_admitted",
        ),
      ).toHaveLength(1)
    } finally {
      await restarted?.manager.shutdown()
      await f.cleanup()
    }
  })

  it("keeps accepted receipts and exact answer pages stable across same-session reverts and restart", async () => {
    const answer = `retained receipt answer ${"😀old answer ".repeat(120)}`
    const f = await fixture([
      { content: [{ type: "text", text: "visible baseline" }] },
      { content: [{ type: "text", text: answer }] },
    ])
    let restarted: Awaited<ReturnType<typeof f.start>> | undefined
    try {
      const baseline = await f.target.startIfIdle({
        content: createUserInput("keep this turn"),
      })
      if (baseline.type !== "started") throw new Error("Expected baseline")
      await expect.poll(() => f.target.status).toBe("idle")
      const control = f.service.bind(f.source.id)
      const request = {
        threadId: f.target.id,
        requestId: "reverted_receipt",
        message: "produce retained receipt answer",
      }
      const sent = await control.send(request)
      const completed = await control.wait([sent], 5_000)
      const answerItemId = completed.results[0]?.answerItemIds?.[0]
      if (answerItemId === undefined) throw new Error("Expected answer item")
      const query = {
        threadId: f.target.id,
        turnId: sent.turnId,
        itemId: answerItemId,
        maxCharacters: 137,
      }
      let page = await control.read(query)
      if (!("items" in page)) throw new Error("Expected transcript")
      expect(page.truncated).toBe(true)
      const firstCursor = page.nextCursor
      if (firstCursor === undefined) throw new Error("Expected initial cursor")
      const chunks = page.items.map((item) => item.text)
      const originalRolloutId = (await f.store.readThread(f.target.id))
        ?.metadata.rolloutId

      await f.manager.revertThread({
        threadId: f.target.id,
        beforeTurnId: sent.turnId,
      })
      const current = await f.store.readThread(f.target.id)
      expect(current?.metadata.id).toBe(f.target.id)
      expect(current?.metadata.rolloutId).not.toBe(originalRolloutId)
      expect(
        current?.rollout.some(
          ({ item }) =>
            item.type === "thread_message_admitted" &&
            item.sourceRequestId === request.requestId,
        ),
      ).toBe(false)
      expect(await control.send(request)).toEqual({
        ...sent,
        delivery: "replayed",
      })
      expect(await control.wait([sent], 0)).toEqual(completed)
      await expect(
        control.send({ ...request, message: "different request content" }),
      ).rejects.toMatchObject({ code: "request_conflict" })
      expect(f.provider.callCount).toBe(2)
      expect(
        JSON.stringify(await control.read({ threadId: f.target.id })),
      ).toContain("visible baseline")
      expect(
        JSON.stringify(await control.read({ threadId: f.target.id })),
      ).not.toContain("retained receipt answer")
      expect(
        await control.read({
          threadId: f.target.id,
          searchTerm: "retained receipt answer",
        }),
      ).toMatchObject({ occurrences: [], truncated: false })
      expect(
        await control.list({ searchTerm: "retained receipt answer" }),
      ).toMatchObject({ threads: [], truncated: false })
      const oldTurn = await control.read({
        threadId: f.target.id,
        turnId: sent.turnId,
      })
      expect(JSON.stringify(oldTurn)).toContain("retained receipt answer")

      // Select the retained rollout explicitly, then replace current history
      // again before continuing either the original or historical cursor.
      const oldPage = await control.read(query)
      if (!("items" in oldPage)) throw new Error("Expected transcript")
      if (oldPage.nextCursor === undefined)
        throw new Error("Expected historical cursor")
      await f.manager.revertThread({
        threadId: f.target.id,
        beforeTurnId: baseline.turnId,
      })
      expect(await control.read({ threadId: f.target.id })).toMatchObject({
        items: [],
      })
      expect(
        await control.read({ ...query, cursor: oldPage.nextCursor }),
      ).toEqual(await control.read({ ...query, cursor: firstCursor }))
      while (page.truncated) {
        if (page.nextCursor === undefined) throw new Error("Expected cursor")
        const next = await control.read({ ...query, cursor: page.nextCursor })
        if (!("items" in next)) throw new Error("Expected transcript")
        chunks.push(...next.items.map((item) => item.text))
        page = next
      }
      expect(JSON.parse(chunks.join(""))).toEqual({
        role: "assistant",
        content: [{ type: "text", text: answer }],
      })
      expect(await control.send(request)).toEqual({
        ...sent,
        delivery: "replayed",
      })
      expect(await control.wait([sent], 0)).toEqual(completed)

      await f.manager.shutdown()
      restarted = await f.start()
      const restored = restarted.service.bind(f.source.id)
      expect(restarted.manager.getThread(f.target.id)).toBeUndefined()
      expect(await restored.send(request)).toEqual({
        ...sent,
        delivery: "replayed",
      })
      expect(restarted.manager.getThread(f.target.id)).toBeUndefined()
      expect(await restored.wait([sent], 0)).toEqual(completed)
      expect(
        JSON.stringify(
          await restored.read({
            threadId: f.target.id,
            itemId: answerItemId,
          }),
        ),
      ).toContain("retained receipt answer")
      await expect(
        restored.send({ ...request, message: "changed after restart" }),
      ).rejects.toMatchObject({ code: "request_conflict" })
      expect(f.provider.callCount).toBe(2)
    } finally {
      await restarted?.manager.shutdown()
      await f.cleanup()
    }
  })

  it.each([
    false,
    true,
  ])("rechecks a receipt when revert replaces its recipient before resume (changed content: %s)", async (changedContent) => {
    const readEntered = Promise.withResolvers<void>()
    const releaseRead = Promise.withResolvers<void>()
    const f = await fixture([
      { content: [{ type: "text", text: "original accepted answer" }] },
      { content: [{ type: "text", text: "must not execute again" }] },
    ])
    try {
      const control = f.service.bind(f.source.id)
      const request = {
        threadId: f.target.id,
        requestId: "revert_during_receipt_read",
        message: "perform this once",
      }
      const sent = await control.send(request)
      const completed = await control.wait([sent], 5_000)
      await expect.poll(() => f.target.status).toBe("idle")
      const originalVersions = f.store.readThreadVersions.bind(f.store)
      vi.spyOn(f.store, "readThreadVersions").mockImplementationOnce(
        async (id) => {
          const stale = await originalVersions(id)
          readEntered.resolve()
          await releaseRead.promise
          return stale
        },
      )
      const retry = control.send({
        ...request,
        message: changedContent ? "changed retry content" : request.message,
      })
      await readEntered.promise
      await f.manager.revertThread({
        threadId: f.target.id,
        beforeTurnId: sent.turnId,
      })
      releaseRead.resolve()
      if (changedContent)
        await expect(retry).rejects.toMatchObject({
          code: "request_conflict",
        })
      else
        expect(await retry).toEqual({
          ...sent,
          delivery: "replayed",
        })
      expect(await control.wait([sent], 0)).toEqual(completed)
      expect(f.provider.callCount).toBe(1)
      expect(
        (await f.store.readThread(f.target.id))?.rollout.some(
          ({ item }) => item.type === "thread_message_admitted",
        ),
      ).toBe(false)
    } finally {
      releaseRead.resolve()
      vi.restoreAllMocks()
      await f.cleanup()
    }
  })

  it("replays a reverted unconsumed steering receipt with its original recipient turn", async () => {
    const entered = Promise.withResolvers<void>()
    const f = await fixture([
      { assertRequest: () => entered.resolve(), waitForAbort: true },
    ])
    try {
      const original = await f.target.startIfIdle({
        content: createUserInput("hold this turn"),
      })
      if (original.type !== "started") throw new Error("Expected original turn")
      await entered.promise
      const control = f.service.bind(f.source.id)
      const request = {
        threadId: f.target.id,
        requestId: "reverted_steering",
        message: "not consumed before interruption",
      }
      const sent = await control.send(request)
      expect(sent).toMatchObject({
        delivery: "steered",
        turnId: original.turnId,
      })
      await f.target.interruptTurn(original.turnId)
      await expect.poll(() => f.target.status).toBe("idle")
      const incomplete = await control.wait([sent], 0)
      expect(incomplete).toMatchObject({
        results: [{ status: "delivery_incomplete", consumed: false }],
      })
      await f.manager.revertThread({
        threadId: f.target.id,
        beforeTurnId: original.turnId,
      })
      expect(await control.send(request)).toEqual({
        ...sent,
        delivery: "replayed",
      })
      expect(await control.wait([sent], 0)).toEqual(incomplete)
      await expect(
        control.send({ ...request, message: "changed steering" }),
      ).rejects.toMatchObject({ code: "request_conflict" })
      expect(f.provider.callCount).toBe(1)
    } finally {
      await f.cleanup()
    }
  })

  it("keeps the foreground available while an independent recipient is still running", async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const script: FauxScriptedResponse[] = [
      {
        assertRequest: async () => {
          entered.resolve()
          await release.promise
        },
        content: [{ type: "text", text: "reviewed" }],
      },
    ]
    const f = await fixture(script, "super_agent")
    try {
      const control = f.service.bind(f.source.id)
      const receipt = await control.send({
        threadId: f.target.id,
        requestId: "review",
        message: "Review the patch",
      })
      await entered.promise
      const requests = [
        {
          thread_id: receipt.threadId,
          turn_id: receipt.turnId,
          request_id: receipt.requestId,
        },
      ]
      script.push(
        {
          stopReason: "tool_use",
          content: [
            {
              type: "tool_call",
              id: "check",
              name: "wait_threads",
              input: { requests },
            },
          ],
        },
        { content: [{ type: "text", text: "Still running" }] },
        { content: [{ type: "text", text: "Yes, we can chat" }] },
      )
      await f.source.startIfIdle({ content: createUserInput("Any news?") })
      await expect.poll(() => f.source.status).toBe("idle")
      const result = f.provider.requests
        .at(-1)
        ?.messages.find(
          (message) =>
            message.role === "tool" && message.toolCallId === "check",
        )
      expect(JSON.stringify(result)).toContain("running")
      await f.source.startIfIdle({ content: createUserInput("Can we chat?") })
      await expect.poll(() => f.source.status).toBe("idle")
      expect(JSON.stringify(f.provider.requests.at(-1)?.messages)).toContain(
        "Can we chat?",
      )
      expect(f.target.status).toBe("active")
      release.resolve()
      expect(await control.wait([receipt], 5_000)).toMatchObject({
        reason: "completed",
        results: [{ status: "completed", consumed: true }],
      })
    } finally {
      release.resolve()
      await f.cleanup()
    }
  })

  it("steers a busy root without starting another turn and distinguishes timeout and cancellation", async () => {
    const entered = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>()
    const f = await fixture([
      {
        assertRequest: async () => {
          entered.resolve()
          await release.promise
        },
        content: [{ type: "text", text: "first sample" }],
      },
      { content: [{ type: "text", text: "handled steering" }] },
    ])
    try {
      const original = await f.target.startIfIdle({
        content: createUserInput("user work"),
      })
      if (original.type !== "started") throw new Error("Expected start")
      await entered.promise
      const control = f.service.bind(f.source.id)
      const sent = await control.send({
        threadId: f.target.id,
        requestId: "busy",
        message: "Additional independent work",
      })
      expect(sent).toMatchObject({
        delivery: "steered",
        turnId: original.turnId,
      })
      const wait = createThreadCollaborationTools().find(
        (tool) => tool.toolName.name === "wait_threads",
      )
      if (!wait) throw new Error("Missing wait tool")
      const poll = {
        requests: [
          {
            thread_id: sent.threadId,
            turn_id: sent.turnId,
            request_id: sent.requestId,
          },
        ],
        timeout_ms: 0,
      }
      const repeated = new RepeatedToolCalls()
      for (let i = 0; i < 3; i++) {
        const result = await wait.execute(poll, {
          workspaceRoot: f.root,
          threadCollaboration: control,
        })
        expect(result).toMatchObject({
          ok: true,
          output: {
            reason: "timeout",
            results: [{ status: "running", consumed: false }],
          },
        })
        repeated.observe("wait_threads", poll, wait.effect, result, {
          content: [{ type: "text", text: result.content }],
        })
      }
      expect(repeated.beforeSampling()).toBeUndefined()
      const abort = new AbortController()
      const waiting = control.wait([sent], 5_000, abort.signal)
      abort.abort()
      expect(await waiting).toMatchObject({
        reason: "aborted",
        results: [{ status: "running" }],
      })
      expect(f.target.status).toBe("active")
      release.resolve()
      expect(await control.wait([sent], 5_000)).toMatchObject({
        reason: "completed",
        results: [{ status: "completed", consumed: true }],
      })
      expect(
        JSON.stringify(
          await control.read({ threadId: f.target.id, turnId: sent.turnId }),
        ),
      ).toContain("Additional independent work")
      const stored = await f.store.readThread(f.target.id)
      expect(
        stored?.rollout.filter(({ item }) => item.type === "turn_started"),
      ).toHaveLength(1)
      expect(JSON.stringify(f.provider.requests[1]?.messages)).toContain(
        "Additional independent work",
      )
    } finally {
      release.resolve()
      await f.cleanup()
    }
  })

  it("reports an unconsumed cancelled message as incomplete, never as a completed task", async () => {
    const entered = Promise.withResolvers<void>()
    const f = await fixture([
      { assertRequest: () => entered.resolve(), waitForAbort: true },
    ])
    try {
      const control = f.service.bind(f.source.id)
      await f.target.startIfIdle({ content: createUserInput("hold") })
      await entered.promise
      const sent = await control.send({
        threadId: f.target.id,
        requestId: "cancelled",
        message: "not yet sampled",
      })
      await f.target.interruptTurn(sent.turnId)
      await expect.poll(() => f.target.status).toBe("idle")
      expect(await control.wait([sent], 0)).toMatchObject({
        results: [{ status: "delivery_incomplete", consumed: false }],
      })
      expect(
        await control.wait([{ ...sent, turnId: "unrelated" }], 0),
      ).toMatchObject({ results: [{ status: "not_found" }] })
      await expect(
        control.send({
          threadId: f.source.id,
          requestId: "self",
          message: "self",
        }),
      ).rejects.toMatchObject({ code: "self_target" })
    } finally {
      await f.cleanup()
    }
  })

  it("reads every in-turn input by its search hit and owning turn after restart", async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const f = await fixture([
      {
        assertRequest: async () => {
          entered.resolve()
          await release.promise
        },
        content: [{ type: "text", text: "first sample" }],
      },
      { content: [{ type: "text", text: "done" }] },
    ])
    const threadId = f.target.id
    try {
      const started = await f.target.startIfIdle({
        content: createUserInput("Start"),
      })
      if (started.type !== "started") throw new Error("Expected start")
      const { turnId } = started
      await entered.promise
      const messages = ["Consult neon", "Where?\nWorkspace"]
      for (const [index, text] of messages.entries()) {
        expect(
          await f.target.steer(
            {
              content: createUserInput(text),
              purpose: index === 0 ? "message" : "question_answer",
            },
            turnId,
          ),
        ).toMatchObject({ type: "steered", turnId })
      }
      release.resolve()
      await vi.waitFor(() => expect(f.target.status).toBe("idle"))
      await f.store.flushThread(threadId)
      expect(
        await f.service
          .bind(f.source.id)
          .read({ threadId, searchTerm: "Consult neon" }),
      ).toMatchObject({ occurrences: [{ turnId }] })
      await f.manager.shutdown()
      await f.store.close()
      {
        using db = new DatabaseSync(join(f.root, "sessions.sqlite"))
        db.exec("UPDATE projection_version SET version=0")
      }
      const reopened = await f.start()
      try {
        const reader = reopened.service.bind(f.source.id)
        const inputIds = [started.inputItemId]
        for (const text of messages) {
          const hits = await reader.read({ threadId, searchTerm: text })
          const hit = "occurrences" in hits && hits.occurrences[0]
          if (!hit) throw new Error("Missing search hit")
          expect(hit.turnId).toBe(turnId)
          inputIds.push(hit.itemId)
          for (const filter of [{}, { turnId }]) {
            expect(
              await reader.read({ threadId, itemId: hit.itemId, ...filter }),
            ).toMatchObject({
              items: [{ itemId: hit.itemId, turnId }],
            })
          }
        }
        const page = await reader.read({ threadId, turnId })
        if (!("items" in page)) throw new Error("Missing transcript")
        expect(
          page.items
            .map((item) => item.itemId)
            .filter((id) => inputIds.includes(id)),
        ).toEqual(inputIds)
      } finally {
        await reopened.manager.shutdown()
      }
    } finally {
      release.resolve()
      await f.cleanup()
    }
  })

  it("finds a body-only hit and returns every character with precise item IDs and snapshot cursors", async () => {
    const f = await fixture([])
    try {
      const text = `body needle ${"😀long\n".repeat(4000)}`
      await f.store.appendItems(f.target.id, [
        {
          type: "response_item",
          item: {
            id: "input_exact",
            turnId: "turn_exact",
            createdAt: "2026-10-11T00:00:00Z",
            item: { role: "user", content: [{ type: "text", text }] },
          },
        },
      ])
      await f.store.flushThread(f.target.id)
      const control = f.service.bind(f.source.id)
      expect(await control.list({ searchTerm: "needle" })).toMatchObject({
        threads: [{ threadId: f.target.id }],
        truncated: false,
      })
      const occurrences = await control.read({
        threadId: f.target.id,
        searchTerm: "needle",
      })
      expect(occurrences).toMatchObject({
        occurrences: [{ itemId: "input_exact", turnId: "turn_exact" }],
      })
      const fullHistoryRead = vi.spyOn(f.store, "readThread")
      let page = await control.read({
        threadId: f.target.id,
        itemId: "input_exact",
        maxCharacters: 997,
      })
      if (!("items" in page)) throw new Error("Expected transcript")
      const chunks: string[] = []
      const cursor = page.nextCursor
      expect(cursor).toBeTypeOf("string")
      if (cursor === undefined) throw new Error("Expected continuation cursor")
      await f.store.appendItems(f.target.id, [
        {
          type: "response_item",
          item: {
            id: "later",
            turnId: "later_turn",
            createdAt: "2026-10-11T00:01:00Z",
            item: {
              role: "user",
              content: [{ type: "text", text: "new after snapshot" }],
            },
          },
        },
      ])
      for (;;) {
        if (!("items" in page)) throw new Error("Expected transcript")
        expect(page.items[0]?.offset).toBe(chunks.join("").length)
        chunks.push(...page.items.map((item) => item.text))
        if (!page.truncated) break
        if (page.nextCursor === undefined)
          throw new Error("Expected next cursor")
        page = await control.read({
          threadId: f.target.id,
          itemId: "input_exact",
          cursor: page.nextCursor,
          maxCharacters: 997,
        })
      }
      expect(page).toMatchObject({
        snapshot: { itemCount: 1, newerItemsAvailable: true },
      })
      expect(fullHistoryRead).not.toHaveBeenCalled()
      expect(JSON.parse(chunks.join(""))).toEqual({
        role: "user",
        content: [{ type: "text", text }],
      })
      await expect(
        control.read({ threadId: f.source.id, itemId: "input_exact", cursor }),
      ).rejects.toMatchObject({ code: "invalid_cursor" })
      const tool = createThreadCollaborationTools().find(
        (tool) => canonicalToolName(tool.toolName) === "read_thread",
      )
      if (tool === undefined) throw new Error("Missing read tool")
      const result = await tool.execute(
        { thread_id: f.target.id, item_id: "input_exact" },
        { workspaceRoot: process.cwd(), threadCollaboration: control },
      )
      expect(result.ok).toBe(true)
      const projected = await result.presentation?.toModelContent({
        maxBytes: 800,
        maxLines: 10,
      })
      expect(JSON.stringify(projected)).toContain("retry")
      expect(projected?.toolContentTruncated).toBe(true)
    } finally {
      await f.cleanup()
    }
  })

  it("reports the side-chat fork checkpoint in read_thread and lets callers jump directly to side-chat turns or read inherited history", async () => {
    const f = await fixture([
      { content: [{ type: "text", text: "Parent answer" }] },
      { content: [{ type: "text", text: "TTL drifted by 60s." }] },
    ])
    try {
      const parentTurn = await f.source.startIfIdle({
        content: createUserInput("Parent question"),
      })
      if (parentTurn.type !== "started") throw new Error("Expected parent turn")
      await expect.poll(() => f.source.status).toBe("idle")
      await f.store.flushThread(f.source.id)
      const parentSummary = await f.store.readThreadSummary(f.source.id)
      const inheritedThroughSeq = parentSummary?.latestCompletionSeq
      if (!parentSummary || inheritedThroughSeq === undefined)
        throw new Error("Expected parent completion seq")

      const side = await f.manager.createSideThread({
        threadId: createSessionId(),
        source: {
          threadId: f.source.id,
          rolloutId: parentSummary.rolloutId,
          throughSeq: inheritedThroughSeq,
        },
      })
      const sideTurn = await side.startIfIdle({
        content: createUserInput("Why did cache expire?"),
      })
      if (sideTurn.type !== "started") throw new Error("Expected side turn")
      await expect.poll(() => side.status).toBe("idle")
      await f.store.flushThread(side.id)

      const control = f.service.bind(f.source.id)
      const firstPage = await control.read({ threadId: side.id, limit: 2 })
      if (!("items" in firstPage)) throw new Error("Expected transcript page")
      expect(firstPage.sideChat).toMatchObject({
        parentThreadId: f.source.id,
      })
      expect(firstPage.sideChat?.inheritedItemCount).toBeGreaterThanOrEqual(2)
      expect(firstPage.sideChat?.ownItemCount).toBeGreaterThanOrEqual(2)
      expect(firstPage.sideChat?.checkpointItemId).toBeTypeOf("string")
      expect(firstPage.sideChat?.firstSideChatItemId).toBeTypeOf("string")
      const sideChatCursor = firstPage.sideChat?.sideChatCursor
      expect(sideChatCursor).toBeTypeOf("string")
      if (sideChatCursor === undefined)
        throw new Error("Expected sideChatCursor")

      // Earlier inherited history remains readable from page 1.
      expect(firstPage.items.map((item) => item.text).join("\n")).toContain(
        "Parent question",
      )

      // Jumping to sideChatCursor reads directly from the side chat's own turns.
      const ownPage = await control.read({
        threadId: side.id,
        cursor: sideChatCursor,
      })
      if (!("items" in ownPage)) throw new Error("Expected own transcript page")
      expect(ownPage.items[0]?.itemId).toBe(
        firstPage.sideChat?.firstSideChatItemId,
      )
      const ownText = ownPage.items.map((item) => item.text).join("\n")
      expect(ownText).toContain("Why did cache expire?")
      expect(ownText).toContain("TTL drifted by 60s.")
      expect(ownText).not.toContain("Parent question")
    } finally {
      await f.cleanup()
    }
  })
})
