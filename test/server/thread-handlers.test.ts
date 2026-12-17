import { DatabaseSync } from "node:sqlite"
import { createTestSessionStorage } from "../support/session-storage.ts"
import { execFile } from "node:child_process"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createRolloutAssets } from "../../src/core/rollout-assets.ts"
import { ThreadManager } from "../../src/core/thread-manager.ts"
import { createUserInput } from "../../src/core/user-input.ts"
import { draftToEditorParts } from "../../src/gui/input-draft.ts"
import {
  createYakitoriError,
  YakitoriErrorCode,
} from "../../src/kernel/errors.ts"
import { isKernelEvent } from "../../src/kernel/events.ts"
import {
  HookEvent,
  type HookRunner,
} from "../../src/runtime/extensions/hooks.ts"
import {
  ModelStopReason,
  type StreamFn,
} from "../../src/runtime/models/model.ts"
import { createModelProvider } from "../../src/runtime/models/model-provider.ts"
import { createPermissionGate } from "../../src/runtime/permission-gate.ts"
import { createProviderRegistry } from "../../src/runtime/models/provider-registry.ts"
import { createSkillsLoader } from "../../src/runtime/extensions/skills.ts"
import { readPdf } from "../../src/runtime/tools/read-pdf.ts"
import { createToolRegistry } from "../../src/runtime/tools/registry.ts"
import { createTurnProcessor } from "../../src/runtime/turn-processor.ts"
import { createSessionEventHub } from "../../src/server/event-hub.ts"
import { createThreadServerHandlers } from "../../src/server/handlers.ts"
import { InputQueue } from "../../src/server/input-queue.ts"
import { mapRolloutEvent } from "../../src/server/session-event-projection.ts"
import type { ThreadServerHandlers } from "../../src/server/session-handler-contract.ts"
import type { ThreadStore } from "../../src/core/thread-store.ts"
import { displayRecord } from "../../src/core/display-window.ts"
import { MemoryThreadStore } from "../core/memory-thread-store.ts"
import { messageContent } from "../fixtures/model-history.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { pdfFixture } from "../runtime/tools/pdf-fixture.ts"
import { requireStoredAssetSource } from "../support/asset-source.ts"
import { createFauxProvider } from "../support/faux-provider.ts"
import { waitForValue } from "../support/wait-for-value.ts"

const testUserHome = vi.hoisted(() => ({ path: "" }))
vi.mock("node:os", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:os")>()),
  homedir: () => testUserHome.path,
}))
beforeEach(async () => {
  testUserHome.path = await mkdtemp(join(tmpdir(), "yakitori-handler-home-"))
})

const cleanups: Array<() => Promise<void>> = []
const executeFile = promisify(execFile)

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()))
  await rm(testUserHome.path, { recursive: true, force: true })
})

async function completedTurnEvents(
  handlers: ThreadServerHandlers,
  sessionId: string,
) {
  const history = await handlers.listCompletedTurns({
    sessionId,
    view: "summary",
    limit: 100,
  })
  if (!history.ok) throw new Error(history.error.message)
  if (history.value.view !== "summary")
    throw new Error("Expected turn summaries")
  return history.value.turns.toReversed().flatMap((turn) => turn.events)
}

async function journalDisplayEvents(store: ThreadStore, sessionId: string) {
  const stored = await store.readThread(sessionId)
  if (stored === undefined) throw new Error("Missing stored session")
  return stored.rollout
    .flatMap((record) =>
      record.item.type === "session_meta"
        ? [record]
        : record.item.type === "turn_context"
          ? []
          : (displayRecord(record) ?? []),
    )
    .map((record) => mapRolloutEvent(record, sessionId))
}

describe("thread server handlers", () => {
  it.each([
    "undo",
    "edit",
  ] as const)("%s replaces history under the same session id, retires the actor and clears durable queued input", async (reason) => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-revert-live-"))
    const store = await createTestSessionStorage({
      root: join(workspace, "store"),
    })
    const queuePath = join(workspace, "queue.sqlite")
    const inputQueue = new InputQueue(queuePath)
    const sampling = deferred<void>()
    let calls = 0
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
          stream: async function* (request) {
            calls += 1
            if (calls === 2) {
              sampling.resolve()
              await new Promise<void>((resolve) => {
                if (request.signal?.aborted) resolve()
                else
                  request.signal?.addEventListener("abort", () => resolve(), {
                    once: true,
                  })
              })
              yield { type: "cancelled" }
              return
            }
            yield {
              type: "response",
              response: {
                stopReason: ModelStopReason.EndTurn,
                content: [
                  {
                    type: "text",
                    text:
                      calls === 1 ? "retained answer" : "replacement answer",
                  },
                ],
              },
            }
          },
        }),
    })
    const eventHub = {
      publishDurable: vi.fn(),
      publishTransient: vi.fn(),
      resetSession: vi.fn(),
    }
    const notifySessionHistoryReset = vi.fn()
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
      inputQueue,
      eventHub,
      notifySessionHistoryReset,
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await handlers.close()
      inputQueue.close()
      await rm(workspace, { recursive: true, force: true })
    })
    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    const first = await handlers.admitInput({
      sessionId,
      requestId: "retained",
      content: createUserInput("keep this"),
    })
    if (!first.ok) throw new Error(first.error.message)
    if (!("inputId" in first.value))
      throw new Error("Expected idle input to start a Turn.")
    const firstInputId = first.value.inputId
    await expect
      .poll(async () =>
        (await store.readThread(sessionId))?.rollout.some(
          ({ item }) =>
            item.type === "turn_completed" && item.turnId === "retained",
        ),
      )
      .toBe(true)
    const original = manager.getThread(sessionId)
    if (original === undefined) throw new Error("Missing original actor.")
    await expect.poll(() => original.status).toBe("idle")
    const originalRolloutId = original.snapshot().metadata.rolloutId
    const second = await handlers.admitInput({
      sessionId,
      requestId: "replaced",
      content: createUserInput("remove this"),
    })
    if (!second.ok) throw new Error(second.error.message)
    if (!("inputId" in second.value))
      throw new Error("Expected idle input to start a Turn.")
    await sampling.promise
    const queued = await handlers.queueInput({
      sessionId,
      requestId: "abandoned_queue",
      content: createUserInput("must never run"),
    })
    if (!queued.ok) throw new Error(queued.error.message)
    expect(inputQueue.list(sessionId)).toHaveLength(1)
    await store.sidebar.update({
      type: "session",
      sessionId,
      title: "Pinned title",
      sectionId: "pinned",
    })
    const sidebarBefore = await store.sidebar.read()
    const reverted = await handlers.revertSession({
      sessionId,
      atInputId: second.value.inputId,
      reason,
      ...(reason === "edit"
        ? { content: createUserInput("edited input") }
        : {}),
    })
    if (!reverted.ok) throw new Error(reverted.error.message)
    expect(reverted.value.session).toMatchObject({
      id: sessionId,
      title: "Pinned title",
      sectionId: "pinned",
    })
    expect(await store.sidebar.read()).toEqual(sidebarBefore)
    expect(original.status).toBe("shutdown")
    expect(manager.getThread(sessionId)).not.toBe(original)
    expect(
      manager.getThread(sessionId)?.snapshot().metadata.rolloutId,
    ).not.toBe(originalRolloutId)
    expect(eventHub.resetSession).toHaveBeenCalledExactlyOnceWith(sessionId)
    expect(notifySessionHistoryReset).toHaveBeenCalledExactlyOnceWith(sessionId)
    const versions = await store.readThreadVersions(sessionId)
    expect(
      versions[1]?.rollout.find(
        ({ item }) =>
          item.type === "turn_completed" && item.turnId === "replaced",
      )?.item,
    ).toMatchObject({ outcome: "interrupted" })
    expect(inputQueue.list(sessionId)).toEqual([])
    const secondConnection = new InputQueue(queuePath)
    try {
      expect(secondConnection.list(sessionId)).toEqual([])
    } finally {
      secondConnection.close()
    }
    expect(reverted.value).not.toHaveProperty("events")
    const replay = await completedTurnEvents(handlers, sessionId)
    expect(replay).toContainEqual(
      expect.objectContaining({
        type: "input.admitted",
        data: expect.objectContaining({ inputId: firstInputId }),
      }),
    )
    expect(replay).toContainEqual(
      expect.objectContaining({
        type: "item.completed",
        data: expect.objectContaining({
          item: expect.objectContaining({
            type: "agent_message",
            content: [{ type: "text", text: "retained answer" }],
          }),
        }),
      }),
    )
    if (reason === "undo") {
      expect(calls).toBe(2)
      const admitted = await handlers.admitInput({
        sessionId,
        requestId: "after_undo",
        content: createUserInput("fresh input"),
      })
      if (!admitted.ok) throw new Error(admitted.error.message)
    }
    await expect
      .poll(
        async () =>
          (await store.readThread(sessionId))?.rollout.filter(
            ({ item }) => item.type === "turn_completed",
          ).length,
      )
      .toBe(2)
    expect(calls).toBe(3)
    const current = await store.readThread(sessionId)
    const userInputs = current?.rollout.flatMap(({ item }) =>
      item.type === "response_item" &&
      item.item.item.role === "user" &&
      item.item.item.context === undefined
        ? item.item.item.content.flatMap((block) =>
            block.type === "text" ? [block.text] : [],
          )
        : [],
    )
    expect(userInputs).toEqual([
      "keep this",
      reason === "edit" ? "edited input" : "fresh input",
    ])
    const listed = await handlers.listSessions()
    if (!listed.ok) throw new Error(listed.error.message)
    expect(listed.value.sessions.map(({ id }) => id)).toEqual([sessionId])
  })

  it.each([
    "allow",
    "deny",
  ] as const)("resolves %s permission only for the matching Session, Turn and request", async (behavior) => {
    const store = new MemoryThreadStore()
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: createFauxProvider([]).stream,
          toolRegistry: createToolRegistry([]),
        }),
    })
    const gate = createPermissionGate()
    const abort = new AbortController()
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
      resolvePermission: gate.resolve,
    })
    cleanups.push(async () => {
      abort.abort()
      await manager.shutdown()
      await handlers.close()
    })
    const created = await handlers.createSession()
    const other = await handlers.createSession()
    if (!created.ok || !other.ok) throw new Error("Missing test Session.")
    const sessionId = created.value.session.id
    const pending = gate.request({
      sessionId,
      turnId: "turn_permission",
      toolCallId: "call_permission",
      action: "command_execution",
      signal: abort.signal,
      timeoutMs: 10_000,
    })
    const request = gate.list(sessionId)[0]
    if (request === undefined) throw new Error("Missing permission request.")
    const answer = {
      sessionId,
      turnId: request.turnId,
      permissionRequestId: request.permissionRequestId,
      behavior,
      reason: { kind: `user_${behavior}` },
    }
    expect(
      await handlers.resolvePermission({ ...answer, behavior: "allow_always" }),
    ).toMatchObject({ ok: false, error: { code: "invalid_input" } })
    for (const mismatch of [
      { sessionId: other.value.session.id },
      { turnId: "turn_wrong" },
      { permissionRequestId: "permission_wrong" },
    ]) {
      expect(
        await handlers.resolvePermission({ ...answer, ...mismatch }),
      ).toMatchObject({ ok: false, error: { code: "not_found" } })
    }
    expect(gate.list(sessionId)).toHaveLength(1)
    expect(await handlers.resolvePermission(answer)).toMatchObject({ ok: true })
    await expect(pending).resolves.toEqual({
      kind: behavior,
      reason: answer.reason,
    })
    expect(await handlers.resolvePermission(answer)).toMatchObject({
      ok: false,
      error: { code: "not_found" },
    })
  })

  it("acknowledges cancellation before the running Turn finishes cleanup", async () => {
    const store = new MemoryThreadStore()
    const sampling = deferred<void>()
    const finish = deferred<void>()
    const stream: StreamFn = async function* () {
      sampling.resolve()
      await finish.promise
      yield { type: "cancelled" }
    }
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream,
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
    })
    cleanups.push(async () => {
      finish.resolve()
      await manager.shutdown()
      await handlers.close()
    })
    const created = await handlers.createSession({
      workingDirectory: testUserHome.path,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    const admitted = await handlers.admitInput({
      sessionId,
      requestId: "request_cancel_cleanup",
      content: createUserInput("start"),
    })
    if (!admitted.ok) throw new Error(admitted.error.message)
    await sampling.promise
    expect(
      await handlers.cancelTurn({ sessionId, turnId: "turn_wrong" }),
    ).toMatchObject({ ok: false, error: { code: "not_found" } })
    expect(
      await handlers.cancelTurn({
        sessionId,
        turnId: admitted.value.turnId,
        reason: "user stop",
      }),
    ).toMatchObject({ ok: true })
    expect(
      (await store.readThread(sessionId))?.rollout.some(
        ({ item }) => item.type === "turn_completed",
      ),
    ).toBe(false)
    finish.resolve()
    await expect
      .poll(
        async () =>
          (await store.readThread(sessionId))?.rollout.find(
            ({ item }) => item.type === "turn_completed",
          )?.item,
      )
      .toMatchObject({
        type: "turn_completed",
        outcome: "interrupted",
      })
  })

  it("rejects legacy live shapes and applies a single UTF-8 byte budget for authored text", async () => {
    const store = new MemoryThreadStore()
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: createFauxProvider([
            { content: [{ type: "text", text: "done" }] },
          ]).stream,
          toolRegistry: createToolRegistry([]),
        }),
    })
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
      maxInputBytes: 3,
    })
    cleanups.push(async () => {
      await handlers.close()
      await manager.shutdown()
    })
    for (const method of [
      handlers.admitInput,
      handlers.queueInput,
      handlers.steerInput,
    ]) {
      const request = {
        sessionId: "session_00000000-0000-4000-8000-000000000000",
        requestId: "request_budget",
        expectedTurnId: "turn_budget",
      }
      expect(
        await method({ ...request, content: { kind: "text", text: "x" } }),
      ).toMatchObject({ ok: false, error: { code: "invalid_input" } })
      expect(
        await method({
          ...request,
          content: inputFixture([
            { type: "text", text: "é" },
            { type: "text", text: "é" },
          ]),
        }),
      ).toMatchObject({
        ok: false,
        error: { details: { field: "content.text", maxBytes: 3 } },
      })
      expect(
        await method({
          ...request,
          content: inputFixture([{ type: "audio", data: "unsupported" }]),
        }),
      ).toMatchObject({ ok: false, error: { code: "invalid_input" } })
      expect(
        await method({
          ...request,
          content: { ...createUserInput(""), unexpected: "parallel" },
        }),
      ).toMatchObject({ ok: false, error: { code: "invalid_input" } })
      const document = {
        type: "document",
        name: "report.pdf",
        mediaType: "application/pdf",
        sizeBytes: 128,
        file: {
          rolloutId: "session_fixture",
          path: "attachments/staging/draft/1.pdf",
        },
      }
      for (const invalid of [
        { ...document, mediaType: "text/plain" },
        { ...document, sizeBytes: 0 },
        { ...document, sizeBytes: 1.5 },
        { ...document, name: "x".repeat(256) },
        { ...document, file: { ...document.file, rolloutId: "../escape" } },
        { ...document, data: "inline payload" },
        { ...document, detail: "high" },
      ])
        expect(
          await method({
            ...request,
            content: inputFixture([invalid]),
          }),
        ).toMatchObject({ ok: false, error: { code: "invalid_input" } })
    }
  })

  it("runs manual compaction through the shared task lifecycle and rejects duplicate requests", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-handler-compact-"))
    const store = await createTestSessionStorage({
      root: join(workspace, "store"),
    })
    let requests = 0
    let releaseCompaction!: () => void
    const compactionGate = new Promise<void>((resolve) => {
      releaseCompaction = resolve
    })
    const stream: StreamFn = async function* () {
      requests += 1
      if (requests === 2) await compactionGate
      yield {
        type: "response",
        response: {
          stopReason: ModelStopReason.EndTurn,
          content: [
            {
              type: "text",
              text: requests === 1 ? "original answer" : "durable summary",
            },
          ],
        },
      }
    }
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream,
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
    })
    cleanups.push(async () => {
      releaseCompaction()
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })
    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    const first = await handlers.admitInput({
      sessionId,
      requestId: "request_before_compact",
      content: inputFixture([
        { type: "text" as const, text: "Remember the goal" },
      ]),
    })
    if (!first.ok) throw new Error(first.error.message)
    const thread = manager.getThread(sessionId)
    if (thread === undefined) throw new Error("Missing live Session.")
    await waitForValue(() =>
      typeof thread.agentStatus === "object" &&
      "completed" in thread.agentStatus
        ? true
        : undefined,
    )

    const compact = await handlers.compactSession({
      sessionId,
      requestId: "request_manual_compact",
    })
    if (!compact.ok) throw new Error(compact.error.message)
    expect(compact.ok).toBe(true)
    expect(compact.value).toMatchObject({
      requestId: "request_manual_compact",
      turnId: "request_manual_compact",
    })
    const replay = await handlers.compactSession({
      sessionId,
      requestId: "request_manual_compact",
    })
    expect(replay).toMatchObject({ ok: false, error: { code: "conflict" } })
    const busy = await handlers.compactSession({
      sessionId,
      requestId: "request_manual_compact_again",
    })
    expect(busy).toMatchObject({ ok: false, error: { code: "conflict" } })
    const incompatibleReplay = await handlers.admitInput({
      sessionId,
      requestId: "request_manual_compact",
      content: inputFixture([{ type: "text" as const, text: "/compact" }]),
    })
    expect(incompatibleReplay).toMatchObject({
      ok: false,
      error: { code: "conflict" },
    })
    releaseCompaction()
    await waitForValue(() =>
      thread.status === "idle" &&
      typeof thread.agentStatus === "object" &&
      "completed" in thread.agentStatus
        ? true
        : undefined,
    )
    expect(requests).toBe(2)
    const saved = await store.readThread(sessionId)
    expect(
      saved?.rollout.find(
        ({ item }) =>
          item.type === "compacted" && item.turnId === "request_manual_compact",
      )?.item,
    ).toMatchObject({
      type: "compacted",
      summary: "durable summary",
    })
    expect(
      saved?.rollout.find(
        ({ item }) =>
          item.type === "turn_completed" &&
          item.turnId === "request_manual_compact",
      )?.item,
    ).toMatchObject({
      outcome: "completed",
      metrics: { modelCalls: 1, toolCalls: 0 },
    })
    expect(
      saved?.rollout.some(
        ({ item }) =>
          item.type === "item_completed" &&
          item.turnId === "request_manual_compact" &&
          item.item.type === "context_compaction" &&
          item.item.status === "completed",
      ),
    ).toBe(true)
    const events = await completedTurnEvents(handlers, sessionId)
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "item.completed",
          data: {
            turnId: "request_manual_compact",
            item: expect.objectContaining({
              type: "context_compaction",
              status: "completed",
            }),
          },
        }),
      ]),
    )
    await manager.closeThread(sessionId)
    const resumed = await manager.resumeThread(sessionId)
    expect(
      resumed
        ?.snapshot()
        .context.history.some(
          ({ item }) =>
            item.role === "user" &&
            item.content.some(
              (block) => block.type === "text" && block.text === "/compact",
            ),
        ),
    ).toBe(false)
    expect(
      (await store.readThread(sessionId))?.rollout.some(
        ({ item }) =>
          item.type === "response_item" &&
          item.item.turnId === "request_manual_compact" &&
          item.item.item.role === "user",
      ),
    ).toBe(false)
    expect(resumed?.snapshot().context.history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          item: expect.objectContaining({
            role: "compaction",
            mode: "summary",
            text: "durable summary",
          }),
        }),
      ]),
    )
    const resumedReplay = await handlers.compactSession({
      sessionId,
      requestId: "request_manual_compact",
    })
    expect(resumedReplay).toMatchObject({
      ok: false,
      error: { code: "conflict" },
    })
    expect(requests).toBe(2)
  })

  it("reads prior turn cache policy from the durable rollout after the selected model changes", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-handler-cache-"))
    const store = new MemoryThreadStore()
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: createFauxProvider([]).stream,
          toolRegistry: createToolRegistry([]),
        }),
    })
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })
    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    const empty = await handlers.readSession({ sessionId })
    if (!empty.ok) throw new Error(empty.error.message)
    expect(empty.value.session.cacheExpiry).toBeUndefined()

    await store.appendItems(sessionId, [
      {
        type: "turn_context",
        context: {
          turnId: "turn_anthropic",
          selection: { provider: "anthropic", model: "claude-sonnet-4-6" },
          configuration: { serviceId: "anthropic" } as never,
        },
      },
      {
        type: "turn_completed",
        turnId: "turn_anthropic",
        outcome: "completed",
        lastRequestStartedAt: "2026-09-20T10:00:00.000Z",
      },
      {
        type: "turn_context",
        context: {
          turnId: "turn_openai",
          selection: { provider: "openai", model: "gpt-6-sol" },
          configuration: {} as never,
        },
      },
    ])
    const stored = await store.readThread(sessionId)
    const completedAt = stored?.rollout.find(
      ({ item }) =>
        item.type === "turn_completed" && item.turnId === "turn_anthropic",
    )?.createdAt
    if (completedAt === undefined)
      throw new Error("Missing durable completion.")
    const read = await handlers.readSession({ sessionId })
    if (!read.ok) throw new Error(read.error.message)
    expect(read.value.session.currentModel?.provider).toBe("openai")
    expect(read.value.session.cacheExpiry).toEqual({
      provider: "anthropic",
      lastTurnCompletedAt: completedAt,
      lastRequestStartedAt: "2026-09-20T10:00:00.000Z",
      ttlDescription: "5 minutes after last use",
      expiresAt: "2026-09-20T10:05:00.000Z",
      status: "estimated",
    })
  })

  it("captures Git identity when the session is created", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-handler-git-"))
    const git = (args: readonly string[]) =>
      executeFile(
        "git",
        [
          "-C",
          workspace,
          "-c",
          "user.name=Handler Test",
          "-c",
          "user.email=handler@example.test",
          ...args,
        ],
        { encoding: "utf8" },
      )
    await git(["init", "--quiet"])
    await writeFile(join(workspace, "tracked.txt"), "tracked\n")
    await git(["add", "."])
    await git(["commit", "--quiet", "-m", "initial"])
    await git(["branch", "-M", "feat/session-context"])
    await git([
      "remote",
      "add",
      "origin",
      "https://github.com/example/project.git",
    ])
    const sha = (await git(["rev-parse", "HEAD"])).stdout.trim()
    const store = new MemoryThreadStore()
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: createFauxProvider([]).stream,
          toolRegistry: createToolRegistry([]),
        }),
    })
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })

    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })

    if (!created.ok) throw new Error(created.error.message)
    expect(created.value.session.gitInfo).toEqual({
      sha,
      branch: "feat/session-context",
      originUrl: "https://github.com/example/project.git",
    })
    expect(
      (await store.readThread(created.value.session.id))?.metadata.gitInfo,
    ).toEqual(created.value.session.gitInfo)
  })

  it("steers input into an active turn and rejects steering an idle session", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-handler-steer-"))
    const store = new MemoryThreadStore()
    const requests: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const stream: StreamFn = async function* (request) {
      const text = request.messages
        .flatMap((message) => (message.role === "user" ? message.content : []))
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("\n")
      requests.push(text)
      if (requests.length === 1) await firstGate
      yield {
        type: "response",
        response: {
          stopReason: ModelStopReason.EndTurn,
          content: [{ type: "text", text: "ok" }],
        },
      }
    }
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream,
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })

    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id

    const idle = await handlers.steerInput({
      sessionId,
      requestId: "request_idle_steer",
      expectedTurnId: "turn_missing",
      content: inputFixture([
        { type: "text" as const, text: "nothing to steer" },
      ]),
    })
    expect(idle.ok).toBe(false)
    if (!idle.ok) expect(idle.error.message).toContain("no_active_turn")

    const admitted = await handlers.admitInput({
      sessionId,
      requestId: "request_first",
      content: inputFixture([
        { type: "text" as const, text: "start the work" },
      ]),
    })
    if (!admitted.ok) throw new Error(admitted.error.message)
    await waitForValue(() => (requests.length === 1 ? true : undefined))

    const wrongTurn = await handlers.steerInput({
      sessionId,
      requestId: "request_wrong_turn",
      expectedTurnId: "turn_other",
      content: inputFixture([{ type: "text" as const, text: "wrong target" }]),
    })
    expect(wrongTurn.ok).toBe(false)
    if (!wrongTurn.ok)
      expect(wrongTurn.error.message).toContain("turn_mismatch")

    const steered = await handlers.steerInput({
      sessionId,
      requestId: "request_steer",
      expectedTurnId: "request_first",
      content: inputFixture([
        { type: "text" as const, text: "also handle this" },
      ]),
    })
    if (!steered.ok) throw new Error(steered.error.message)
    expect(steered.value.turnId).toBe("request_first")

    releaseFirst()
    await waitForValue(() =>
      manager.getThread(sessionId)?.status === "idle" ? true : undefined,
    )

    // The steered input joined the same Turn: the next sampling saw it and
    // the rollout records it durably.
    expect(requests).toHaveLength(2)
    expect(requests[1]).toContain("also handle this")
    const events = await completedTurnEvents(handlers, sessionId)
    expect(
      events.find(
        (event) =>
          isKernelEvent(event) &&
          event.type === "input.admitted" &&
          event.data.steered === true,
      ),
    ).toMatchObject({
      type: "input.admitted",
      data: {
        steered: true,
        content: inputFixture([
          { type: "text" as const, text: "also handle this" },
        ]),
      },
    })
  })

  it.each([
    "image",
    "document",
  ] as const)("queues %s input durably and releases replaced and cancelled request assets", async (attachmentType) => {
    const extension = attachmentType === "image" ? "png" : "pdf"
    const bytes =
      attachmentType === "image" ? pngBytes() : pdfFixture(["Queued PDF"])
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-handler-queue-"))
    const store = new MemoryThreadStore()
    const rolloutAssets = createRolloutAssets(workspace, {
      async validatePdf(bytes) {
        const result = await readPdf({ bytes, format: "native" })
        if (!result.ok) throw new Error(result.message)
      },
      async withMutationLease(_rolloutId, mutate) {
        return mutate()
      },
    })
    const requests: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const stream: StreamFn = async function* (request) {
      const text = request.messages
        .flatMap((message) => (message.role === "user" ? message.content : []))
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("\n")
      requests.push(text)
      if (requests.length === 1) await firstGate
      yield {
        type: "response",
        response: {
          stopReason: ModelStopReason.EndTurn,
          content: [{ type: "text", text: "ok" }],
        },
      }
    }
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream,
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
          rolloutAssets,
        }),
    })
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
      rolloutAssets,
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })

    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id

    const admitted = await handlers.admitInput({
      sessionId,
      requestId: "request_first",
      content: inputFixture([
        { type: "text" as const, text: "start the work" },
      ]),
    })
    if (!admitted.ok) throw new Error(admitted.error.message)
    await waitForValue(() => (requests.length === 1 ? true : undefined))

    await mkdir(join(workspace, "files", sessionId), { recursive: true })
    const attachments = await rolloutAssets.importAttachmentBytes(
      sessionId,
      "draft_queue_cancel",
      [{ name: `queued.${extension}`, data: bytes }],
    )

    const queued = await handlers.queueInput({
      sessionId,
      requestId: "request_queued",
      content: inputFixture([
        { type: "text" as const, text: "run after" },
        ...attachments.map((image) => ({ type: attachmentType, ...image })),
      ]),
    })
    if (!queued.ok) throw new Error(queued.error.message)
    expect(queued.ok).toBe(true)
    const queuedEvents = await journalDisplayEvents(store, sessionId)
    expect(queuedEvents.map((event) => event.type)).not.toContain(
      "input.queued",
    )
    const queuedList = await handlers.listQueuedInputs({ sessionId })
    if (!queuedList.ok) throw new Error(queuedList.error.message)
    expect(queuedList.value.items).toEqual([
      expect.objectContaining({
        id: queued.value.inputId,
        input: expect.objectContaining({
          content: expect.objectContaining({
            text: `run after[${attachmentType === "image" ? "Image" : "Document"} 1]`,
            attachments: [
              expect.objectContaining({
                name: `queued.${extension}`,
              }),
            ],
          }),
        }),
      }),
    ])
    expect(
      (await store.readThread(sessionId))?.rollout.some(
        ({ item }) =>
          item.type === "response_item" &&
          item.item.id === queued.value.inputId,
      ),
    ).toBe(false)

    const editedAttachments = await rolloutAssets.importAttachmentBytes(
      sessionId,
      "draft_queue_edit",
      [{ name: `edited.${extension}`, data: bytes }],
    )
    const edited = await handlers.updateQueuedInput({
      sessionId,
      inputId: queued.value.inputId,
      requestId: "request_queued_edit",
      content: inputFixture([
        { type: "text" as const, text: "run after" },
        ...editedAttachments.map((image) => ({
          type: attachmentType,
          ...image,
        })),
      ]),
    })
    if (!edited.ok) throw new Error(edited.error.message)
    expect(edited.value.item.input.submissionId).toBe("request_queued")
    await expect(
      rolloutAssets.read({
        rolloutId: sessionId,
        path: `attachments/requests/request_queued/1.${extension}`,
      }),
    ).rejects.toMatchObject({ code: "ENOENT" })

    const detail = await handlers.readSession({ sessionId })
    if (!detail.ok) throw new Error(detail.error.message)
    expect(detail.value.session.pendingInputs).toEqual([
      expect.objectContaining({ text: "run after" }),
    ])
    expect(detail.value.session.counts.inputs).toBe(1)
    const queuedInputId = detail.value.session.pendingInputs[0]?.id
    if (queuedInputId === undefined) throw new Error("Missing queued input.")

    const cancelled = await handlers.cancelInput({
      sessionId,
      inputId: queuedInputId,
      reason: "user_cancel",
    })
    if (!cancelled.ok) throw new Error(cancelled.error.message)
    expect((await handlers.listQueuedInputs({ sessionId })).ok).toBe(true)
    await expect(
      rolloutAssets.read({
        rolloutId: sessionId,
        path: `attachments/requests/request_queued_edit/1.${extension}`,
      }),
    ).rejects.toMatchObject({ code: "ENOENT" })

    const after = await handlers.readSession({ sessionId })
    if (!after.ok) throw new Error(after.error.message)
    expect(after.value.session.pendingInputs).toEqual([])

    // Cancelling an already-started or unknown input conflicts.
    const missing = await handlers.cancelInput({
      sessionId,
      inputId: queuedInputId,
    })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.ok).toBe(false)

    const nextAttachments = await rolloutAssets.importAttachmentBytes(
      sessionId,
      "draft_queue_dispatch",
      [{ name: `original-name.${extension}`, data: bytes }],
    )
    const next = await handlers.queueInput({
      sessionId,
      requestId: "request_dispatched",
      content: inputFixture([
        { type: "text" as const, text: "run second" },
        ...nextAttachments.map((image) => ({
          type: attachmentType,
          ...image,
        })),
      ]),
    })
    if (!next.ok) throw new Error(next.error.message)
    releaseFirst()
    await waitForValue(() =>
      requests.length === 2 && manager.getThread(sessionId)?.status === "idle"
        ? true
        : undefined,
    )
    expect(requests).toHaveLength(2)
    expect(requests[0]).toContain("start the work")
    expect(requests[1]).toContain("run second")
    expect(requests[1]).not.toContain("run after")
    const replay = await completedTurnEvents(handlers, sessionId)
    const admittedNext = replay.filter(
      (event) =>
        event.type === "input.admitted" &&
        isKernelEvent(event) &&
        event.data.requestId === "request_dispatched",
    )
    expect(admittedNext).toHaveLength(1)
    expect(admittedNext[0]).toMatchObject({
      data: {
        content: {
          text: `run second[${attachmentType === "image" ? "Image" : "Document"} 1]`,
          attachments: [
            expect.objectContaining({
              name: `original-name.${extension}`,
            }),
          ],
        },
      },
    })
  })

  it("leaves queued input waiting after interruption until a later turn completes", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-queue-interrupt-"))
    const store = new MemoryThreadStore()
    const firstStarted = deferred<void>()
    const releaseFirst = deferred<void>()
    const requests: string[] = []
    const stream: StreamFn = async function* (request) {
      const text = request.messages
        .flatMap((message) => (message.role === "user" ? message.content : []))
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .filter((value) => ["first", "manual", "queued"].includes(value))
        .at(-1)
      if (text !== undefined) requests.push(text)
      if (requests.length === 1) {
        firstStarted.resolve()
        await releaseFirst.promise
      }
      yield {
        type: "response",
        response: {
          stopReason: ModelStopReason.EndTurn,
          content: [{ type: "text", text: "done" }],
        },
      }
    }
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream,
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
    })
    cleanups.push(async () => {
      releaseFirst.resolve()
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })
    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    const first = await handlers.admitInput({
      sessionId,
      requestId: "request_interrupt_first",
      content: inputFixture([{ type: "text" as const, text: "first" }]),
    })
    if (!first.ok) throw new Error(first.error.message)
    await firstStarted.promise
    const queued = await handlers.queueInput({
      sessionId,
      requestId: "request_interrupt_queued",
      content: inputFixture([{ type: "text" as const, text: "queued" }]),
    })
    if (!queued.ok) throw new Error(queued.error.message)
    const interrupted = await handlers.cancelTurn({
      sessionId,
      turnId: "request_interrupt_first",
    })
    if (!interrupted.ok) throw new Error(interrupted.error.message)
    releaseFirst.resolve()
    await waitForValue(() =>
      manager.getThread(sessionId)?.agentStatus === "interrupted" &&
      manager.getThread(sessionId)?.status === "idle"
        ? true
        : undefined,
    )
    expect(requests).toEqual(["first"])
    const waiting = await handlers.listQueuedInputs({ sessionId })
    if (!waiting.ok) throw new Error(waiting.error.message)
    expect(waiting.value.items.map((item) => item.id)).toEqual([
      queued.value.inputId,
    ])

    expect(await manager.closeThread(sessionId)).toBe(true)
    expect(await manager.resumeThread(sessionId)).toBeDefined()
    await Promise.resolve()
    expect(requests).toEqual(["first"])

    const manual = await handlers.admitInput({
      sessionId,
      requestId: "request_interrupt_manual",
      content: inputFixture([{ type: "text" as const, text: "manual" }]),
    })
    if (!manual.ok) throw new Error(manual.error.message)
    await waitForValue(() => (requests.length === 3 ? true : undefined))
    expect(requests).toEqual(["first", "manual", "queued"])
    const drained = await handlers.listQueuedInputs({ sessionId })
    if (!drained.ok) throw new Error(drained.error.message)
    expect(drained.value.items).toEqual([])
  })

  it("queues a cold thread without resuming it and dispatches on resume", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-queue-resume-"))
    const store = new MemoryThreadStore()
    const queue = new InputQueue()
    const rolloutAssets = createRolloutAssets(workspace, {
      async withMutationLease(_rolloutId, mutate) {
        return mutate()
      },
    })
    const seen: string[] = []
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: async function* (request) {
            const text = request.messages
              .flatMap((message) =>
                message.role === "user" ? message.content : [],
              )
              .flatMap((block) => (block.type === "text" ? [block.text] : []))
              .find((value) => value === "after resume[Image 1]")
            if (text !== undefined) seen.push(text)
            yield {
              type: "response",
              response: {
                stopReason: ModelStopReason.EndTurn,
                content: [{ type: "text", text: "done" }],
              },
            }
          },
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
          rolloutAssets,
        }),
    })
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
      inputQueue: queue,
      rolloutAssets,
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await handlers.close()
      queue.close()
      await rm(workspace, { recursive: true, force: true })
    })
    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    expect(await manager.closeThread(sessionId)).toBe(true)
    await mkdir(join(workspace, "files", sessionId), { recursive: true })
    const attachment = await rolloutAssets.importAttachmentBytes(
      sessionId,
      "draft_cold_queue",
      [{ name: "cold.png", data: pngBytes() }],
    )
    const queued = await handlers.queueInput({
      sessionId,
      requestId: "request_after_resume",
      content: inputFixture([
        { type: "text" as const, text: "after resume" },
        ...attachment.map((image) => ({ type: "image" as const, ...image })),
      ]),
    })
    if (!queued.ok) throw new Error(queued.error.message)
    expect(manager.getThread(sessionId)).toBeUndefined()
    expect(seen).toEqual([])
    expect(queue.list(sessionId)).toHaveLength(1)
    await expect(
      rolloutAssets.read({
        rolloutId: sessionId,
        path: "attachments/requests/request_after_resume/1.png",
      }),
    ).resolves.toEqual(pngBytes())
    const longText = await handlers.queueInput({
      sessionId,
      requestId: "request_long_queue_text",
      content: inputFixture([
        { type: "text" as const, text: "x".repeat(300_000) },
      ]),
    })
    if (!longText.ok) throw new Error(longText.error.message)
    expect(queue.list(sessionId)).toHaveLength(2)
    expect(
      await handlers.queueInput({
        sessionId,
        requestId: "request_queue_text_over_limit",
        content: inputFixture([
          { type: "text" as const, text: "x".repeat(1_048_577) },
        ]),
      }),
    ).toMatchObject({ ok: false, error: { code: "invalid_input" } })
    expect(
      await handlers.cancelInput({
        sessionId,
        inputId: longText.value.inputId,
      }),
    ).toMatchObject({ ok: true })
    expect(await handlers.startQueuedInput({ sessionId })).toMatchObject({
      ok: false,
      error: { code: "conflict" },
    })

    expect(await manager.resumeThread(sessionId)).toBeDefined()
    await waitForValue(() => (seen.length === 1 ? true : undefined))
    expect(seen).toEqual(["after resume[Image 1]"])
    const drained = await handlers.listQueuedInputs({ sessionId })
    if (!drained.ok) throw new Error(drained.error.message)
    expect(drained.value.items).toEqual([])
  })

  it("keeps a queued prompt out of history when its hook blocks dispatch", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-queued-hook-"))
    const store = new MemoryThreadStore()
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    let modelCalls = 0
    const hookRunner: HookRunner = {
      async dispose() {},
      async run(request) {
        return {
          continue:
            request.event !== HookEvent.UserPromptSubmit ||
            request.payload.prompt !== "blocked queued input",
          additionalContext: [],
        }
      },
    }
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: async function* () {
            modelCalls += 1
            await firstGate
            yield {
              type: "response",
              response: {
                stopReason: ModelStopReason.EndTurn,
                content: [{ type: "text", text: "done" }],
              },
            }
          },
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
          hookRunner,
        }),
    })
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })
    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    const started = await handlers.admitInput({
      sessionId,
      requestId: "request_running_before_block",
      content: inputFixture([{ type: "text" as const, text: "running input" }]),
    })
    if (!started.ok) throw new Error(started.error.message)
    await waitForValue(() => (modelCalls === 1 ? true : undefined))
    const queued = await handlers.queueInput({
      sessionId,
      requestId: "request_blocked_queued",
      content: inputFixture([
        { type: "text" as const, text: "blocked queued input" },
      ]),
    })
    if (!queued.ok) throw new Error(queued.error.message)
    const beforeDispatch = await journalDisplayEvents(store, sessionId)
    expect(
      beforeDispatch
        .filter(
          (event) =>
            isKernelEvent(event) &&
            "requestId" in event.data &&
            event.data.requestId === "request_blocked_queued",
        )
        .map((event) => event.type),
    ).toEqual([])

    releaseFirst()
    await expect
      .poll(async () =>
        (await store.readThread(sessionId))?.rollout.some(
          ({ item }) =>
            item.type === "turn_completed" &&
            item.turnId === "request_blocked_queued",
        ),
      )
      .toBe(true)
    expect(modelCalls).toBe(1)
    const afterDispatch = await journalDisplayEvents(store, sessionId)
    expect(
      afterDispatch.filter(
        (event) =>
          isKernelEvent(event) &&
          event.type === "input.admitted" &&
          event.data.requestId === "request_blocked_queued",
      ),
    ).toEqual([])
    const detail = await handlers.readSession({ sessionId })
    if (!detail.ok) throw new Error(detail.error.message)
    expect(detail.value.session.pendingInputs).toEqual([])
    expect(detail.value.session.counts.inputs).toBe(1)
  })

  it("updates and reorders waiting inputs before automatic dispatch", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-queue-order-"))
    const store = new MemoryThreadStore()
    const seen: string[] = []
    let releaseFirst!: () => void
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve
    })
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: async function* (request) {
            const text =
              request.messages
                .flatMap((message) =>
                  message.role === "user" ? message.content : [],
                )
                .flatMap((block) => (block.type === "text" ? [block.text] : []))
                .at(-1) ?? ""
            seen.push(text)
            if (seen.length === 1) await firstGate
            yield {
              type: "response",
              response: {
                stopReason: ModelStopReason.EndTurn,
                content: [{ type: "text", text: "ok" }],
              },
            }
          },
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
    })
    cleanups.push(async () => {
      releaseFirst()
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })
    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    const first = await handlers.admitInput({
      sessionId,
      requestId: "request_running",
      content: inputFixture([{ type: "text" as const, text: "running" }]),
    })
    if (!first.ok) throw new Error(first.error.message)
    await waitForValue(() => (seen.length === 1 ? true : undefined))
    const a = await handlers.queueInput({
      sessionId,
      requestId: "request_a",
      content: inputFixture([{ type: "text" as const, text: "a" }]),
    })
    const b = await handlers.queueInput({
      sessionId,
      requestId: "request_b",
      content: inputFixture([{ type: "text" as const, text: "b" }]),
    })
    if (!a.ok || !b.ok) throw new Error("Queue admission failed")
    const editedInPlace = await handlers.updateQueuedInput({
      sessionId,
      inputId: a.value.inputId,
      requestId: "request_a",
      content: inputFixture([
        { type: "text" as const, text: "changed in place" },
      ]),
    })
    if (!editedInPlace.ok) throw new Error(editedInPlace.error.message)
    expect(editedInPlace.value.item.input.submissionId).toBe("request_a")
    const editedWithAnotherRequestId = await handlers.updateQueuedInput({
      sessionId,
      inputId: a.value.inputId,
      requestId: "request_b",
      content: inputFixture([{ type: "text" as const, text: "changed again" }]),
    })
    if (!editedWithAnotherRequestId.ok)
      throw new Error(editedWithAnotherRequestId.error.message)
    expect(editedWithAnotherRequestId.value.item.input.submissionId).toBe(
      "request_a",
    )
    expect(
      await handlers.reorderQueuedInputs({
        sessionId,
        inputIds: [a.value.inputId],
      }),
    ).toMatchObject({ ok: false, error: { code: "invalid_input" } })
    const updated = await handlers.updateQueuedInput({
      sessionId,
      inputId: a.value.inputId,
      requestId: "request_a_edited",
      content: inputFixture([{ type: "text" as const, text: "a edited" }]),
    })
    if (!updated.ok) throw new Error(updated.error.message)
    expect(updated.value.item.id).toBe(a.value.inputId)
    expect(updated.value.item.input.submissionId).toBe("request_a")
    const reordered = await handlers.reorderQueuedInputs({
      sessionId,
      inputIds: [b.value.inputId, a.value.inputId],
    })
    if (!reordered.ok) throw new Error(reordered.error.message)
    expect(reordered.value.items.map((item) => item.id)).toEqual([
      b.value.inputId,
      a.value.inputId,
    ])
    const busyStart = await handlers.startQueuedInput({
      sessionId,
      inputId: a.value.inputId,
    })
    expect(busyStart).toMatchObject({ ok: false, error: { code: "conflict" } })
    expect(
      (await store.readThread(sessionId))?.rollout.some(
        ({ item }) =>
          item.type === "response_item" &&
          item.item.turnId === "request_a_edited",
      ),
    ).toBe(false)
    releaseFirst()
    await waitForValue(() => (seen.length === 3 ? true : undefined))
    expect(seen.slice(1)).toEqual(["b", "a edited"])
    expect(
      (await store.readThread(sessionId))?.rollout.some(
        ({ item }) =>
          item.type === "response_item" && item.item.turnId === "request_a",
      ),
    ).toBe(true)
    const listed = await handlers.listQueuedInputs({ sessionId })
    if (!listed.ok) throw new Error(listed.error.message)
    expect(listed.value.items).toEqual([])
  })

  it("returns healthy search results with an explicit count of unreadable sessions", async () => {
    const root = await mkdtemp(join(tmpdir(), "yakitori-partial-search-"))
    const original = await createTestSessionStorage({ root })
    for (const id of ["session_healthy", "session_unreadable"]) {
      await original.createThread({
        id,
        conversationId: id,
        title: "searchable project conversation",
        createdAt: "2026-09-20T00:00:00.000Z",
        updatedAt: "2026-09-20T00:00:00.000Z",
      })
      await original.persistThread(id, "turn_start")
      await original.shutdownThread(id)
    }
    await original.close()
    using damaged = new DatabaseSync(join(root, "sessions.sqlite"))
    damaged.exec(`INSERT INTO session_events VALUES('session_unreadable',1,'2026-12-01','{"type":"unknown"}',NULL);
      UPDATE projection_version SET version=0`)
    const store = await createTestSessionStorage({ root })
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: createFauxProvider([]).stream,
          toolRegistry: createToolRegistry([]),
        }),
    })
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await handlers.close()
      await rm(root, { recursive: true, force: true })
    })

    const result = await handlers.searchSessions({ searchTerm: "project" })
    if (!result.ok) throw new Error(result.error.message)
    expect(result.value.data.map(({ session }) => session.id)).toEqual([
      "session_healthy",
    ])
    expect(result.value.unavailableSessionCount).toBe(1)

    const archived = await handlers.searchSessions({
      searchTerm: "project",
      archived: true,
    })
    if (!archived.ok) throw new Error(archived.error.message)
    expect(archived.value).toEqual({ data: [] })
  })

  it("searches durable visible history after a Session is closed", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-handler-search-"))
    const store = new MemoryThreadStore()
    const provider = createFauxProvider([
      { content: [{ type: "text", text: "Final NEEDLE response" }] },
    ])
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: provider.stream,
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })
    const created = await handlers.createSession({
      title: "searchable task",
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    const admitted = await handlers.admitInput({
      sessionId,
      requestId: "request_search",
      content: inputFixture([
        { type: "text" as const, text: "A needle in user text" },
      ]),
    })
    if (!admitted.ok) throw new Error(admitted.error.message)
    if (!("inputId" in admitted.value))
      throw new Error("Expected idle input to start a Turn.")
    await waitForValue(() =>
      manager.getThread(sessionId)?.status === "idle" ? true : undefined,
    )
    const closed = await handlers.closeSession({ sessionId })
    if (!closed.ok) throw new Error(closed.error.message)
    expect(manager.getThread(sessionId)).toBeUndefined()

    const searched = await handlers.searchSessions({
      searchTerm: "NeEdLe",
      limit: 10,
    })
    if (!searched.ok) throw new Error(searched.error.message)
    expect(searched.value.data).toEqual([
      expect.objectContaining({
        session: expect.objectContaining({ id: sessionId }),
        snippet: "A needle in user text",
      }),
    ])

    const firstPage = await handlers.searchSessionOccurrences({
      sessionId,
      searchTerm: "needle",
      limit: 1,
    })
    if (!firstPage.ok) throw new Error(firstPage.error.message)
    expect(firstPage.value.data).toEqual([
      expect.objectContaining({
        itemId: admitted.value.inputId,
        snippet: "A needle in user text",
        snippetMatchRange: { start: 2, end: 8 },
      }),
    ])
    expect(firstPage.value.nextCursor).toBeTypeOf("string")
    const secondPage = await handlers.searchSessionOccurrences({
      sessionId,
      searchTerm: "needle",
      limit: 1,
      cursor: firstPage.value.nextCursor,
    })
    if (!secondPage.ok) throw new Error(secondPage.error.message)
    expect(secondPage.value.data).toEqual([
      expect.objectContaining({
        snippet: "Final NEEDLE response",
        snippetMatchRange: { start: 6, end: 12 },
      }),
    ])
    expect(secondPage.value.nextCursor).toBeUndefined()
  })

  it("sums billing usage across Turns while keeping the latest active context", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-handler-usage-"))
    const store = new MemoryThreadStore()
    const provider = createFauxProvider([
      {
        content: [{ type: "text", text: "first" }],
        usage: { inputTokens: 10, outputTokens: 2, activeContextTokens: 9 },
      },
      {
        content: [{ type: "text", text: "second" }],
        usage: { inputTokens: 4, outputTokens: 1, activeContextTokens: 3 },
      },
    ])
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: provider.stream,
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })
    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id

    for (const text of ["first", "second"]) {
      const admitted = await handlers.admitInput({
        sessionId,
        requestId: `request_${text}`,
        content: inputFixture([{ type: "text" as const, text: text }]),
      })
      if (!admitted.ok) throw new Error(admitted.error.message)
      await waitForValue(() =>
        manager.getThread(sessionId)?.status === "idle" ? true : undefined,
      )
    }

    const read = await handlers.readSession({ sessionId })
    if (!read.ok) throw new Error(read.error.message)
    expect(read.value.session.usage).toEqual({
      inputTokens: 14,
      outputTokens: 3,
      activeContextTokens: 3,
    })
  })

  it("publishes context window snapshots as durable events before the turn boundary", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-handler-tokens-"))
    const store = new MemoryThreadStore()
    const provider = createFauxProvider([
      {
        content: [{ type: "text", text: "answer" }],
        usage: { inputTokens: 10, outputTokens: 2, activeContextTokens: 12 },
      },
    ])
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: provider.stream,
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const eventHub = createSessionEventHub()
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
      eventHub,
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })
    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    const delivered: string[] = []
    const subscription = eventHub.subscribe(sessionId, (delivery) => {
      if (delivery.kind === "durable")
        delivered.push(...delivery.events.map((event) => event.type))
    })
    cleanups.push(async () => subscription.close())

    // A catalog model with a known window: 1_050_000 tokens at 100%.
    const admitted = await handlers.admitInput({
      sessionId,
      requestId: "request_tokens",
      content: inputFixture([{ type: "text" as const, text: "answer" }]),
      modelSelection: { provider: "openai", model: "gpt-6-sol" },
    })
    if (!admitted.ok) throw new Error(admitted.error.message)
    await waitForValue(() =>
      manager.getThread(sessionId)?.status === "idle" ? true : undefined,
    )
    await waitForValue(() =>
      delivered.includes("turn.completed") ? true : undefined,
    )

    // The snapshot is its own durable record, delivered ahead of the turn
    // boundary instead of riding turn completion.
    expect(delivered.indexOf("context.tokens")).toBeGreaterThanOrEqual(0)
    expect(delivered.indexOf("context.tokens")).toBeLessThan(
      delivered.indexOf("turn.completed"),
    )

    const history = await handlers.listCompletedTurns({
      sessionId,
      view: "summary",
      limit: 10,
    })
    if (!history.ok) throw new Error(history.error.message)
    expect(history.value.contextTokens).toEqual({
      activeContextTokens: 12,
      capacityTokens: 1_050_000,
      provider: "openai",
      model: "gpt-6-sol",
    })
    const events = await journalDisplayEvents(store, sessionId)
    const snapshots = events.filter((event) => event.type === "context.tokens")
    expect(snapshots).toEqual([
      expect.objectContaining({
        data: {
          turnId: "request_tokens",
          activeContextTokens: 12,
          capacityTokens: 1_050_000,
          provider: "openai",
          model: "gpt-6-sol",
        },
      }),
    ])
  })

  it.each([
    "truncated",
    "refused",
  ] as const)("delivers %s completion metadata through live events and durable replay", async (reason) => {
    const workspace = await mkdtemp(
      join(tmpdir(), "yakitori-handler-completion-"),
    )
    const store = new MemoryThreadStore()
    const stream: StreamFn = async function* () {
      yield {
        type: "response",
        response: {
          stopReason:
            reason === "truncated"
              ? ModelStopReason.Length
              : ModelStopReason.ContentFilter,
          content: [{ type: "text", text: "Partial answer." }],
          ...(reason === "truncated"
            ? { lengthReason: "output" as const }
            : {}),
        },
      }
    }
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream,
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const eventHub = createSessionEventHub()
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
      eventHub,
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })
    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    const outcomes: unknown[] = []
    const subscription = eventHub.subscribe(sessionId, (delivery) => {
      if (
        delivery.kind === "transient" &&
        delivery.event.type === "turn.finished"
      )
        outcomes.push(delivery.event.outcome)
    })
    cleanups.push(async () => subscription.close())
    const admitted = await handlers.admitInput({
      sessionId,
      requestId: "request_completion",
      content: inputFixture([{ type: "text" as const, text: "answer" }]),
    })
    if (!admitted.ok) throw new Error(admitted.error.message)
    await waitForValue(() => outcomes[0])
    const expected = expect.objectContaining({
      status: "completed",
      reason,
      answerItemIds: expect.any(Array),
    })
    expect(outcomes).toEqual([expected])
    const replay = await completedTurnEvents(handlers, sessionId)
    expect(
      replay.find(
        (event) => isKernelEvent(event) && event.type === "turn.completed",
      ),
    ).toMatchObject({
      data: { outcome: expected },
    })
  })

  it.each([
    { behavior: "without rereading history", auxiliary: false },
    {
      behavior: "after replaying an auxiliary writer's missing record",
      auxiliary: true,
    },
  ])("publishes appended records in order $behavior", async ({ auxiliary }) => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-handler-fence-"))
    const store = await createTestSessionStorage({
      root: join(workspace, "store"),
    })
    const provider = createFauxProvider([
      {
        snapshots: ["final answer"],
        content: [
          { type: "reasoning", text: "considering" },
          { type: "text", text: "final answer" },
        ],
      },
    ])
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: provider.stream,
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const eventHub = createSessionEventHub()
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
      eventHub,
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })

    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    const deliveries: string[] = []
    const durable: { seq: number; type: string }[] = []
    const subscription = eventHub.subscribe(sessionId, (delivery) => {
      if (delivery.kind === "transient") {
        deliveries.push(delivery.event.type)
        return
      }
      if (delivery.kind === "durable") {
        deliveries.push(...delivery.events.map((event) => event.type))
        durable.push(...delivery.events.map(({ seq, type }) => ({ seq, type })))
      }
    })
    cleanups.push(async () => subscription.close())

    const extra = auxiliary
      ? await store.appendItems(sessionId, [
          {
            type: "auxiliary_usage",
            source: "session_title",
            requestId: "title_request",
            occurredAt: "2026-10-07T00:00:00Z",
            provider: "faux",
            model: "faux-model",
            usage: {
              inputTokens: 10,
              outputTokens: 2,
              cacheReadInputTokens: 0,
              cacheWriteInputTokens: 0,
            },
          },
        ])
      : undefined
    const originalRead = store.readThread.bind(store)
    let reads = 0
    store.readThread = async () => {
      reads++
      if (!auxiliary)
        throw new Error("Live publication must not reread the rollout.")
      return originalRead(sessionId)
    }

    const admitted = handlers.admitInput({
      sessionId,
      requestId: "request_fenced_delivery",
      content: inputFixture([{ type: "text" as const, text: "answer" }]),
    })
    const result = await admitted
    if (!result.ok) throw new Error(result.error.message)
    await waitForValue(() =>
      deliveries.includes("turn.completed") ? true : undefined,
    )
    expect(reads).toBe(auxiliary ? 1 : 0)
    if (extra !== undefined)
      expect(durable[0]).toEqual({ seq: 3, type: "turn.started" })

    expect(deliveries.indexOf("turn.started")).toBeLessThan(
      deliveries.indexOf("assistant.delta"),
    )
    expect(deliveries.indexOf("assistant.delta")).toBeLessThan(
      deliveries.indexOf("item.completed"),
    )
    expect(deliveries.indexOf("item.completed")).toBeLessThan(
      deliveries.indexOf("turn.completed"),
    )

    store.readThread = originalRead
    const replay = await journalDisplayEvents(store, sessionId)
    expect(durable).toEqual(
      replay
        .filter(({ seq }) => seq > 1)
        .map(({ seq, type }) => ({ seq, type })),
    )
    expect(
      replay.find(
        (event) => isKernelEvent(event) && event.type === "turn.completed",
      ),
    ).toMatchObject({
      type: "turn.completed",
      data: {
        metrics: { modelCalls: 1, toolCalls: 0 },
      },
    })
    expect(
      replay.find(
        (event) =>
          isKernelEvent(event) &&
          event.type === "item.completed" &&
          event.data.item.type === "agent_message",
      ),
    ).toMatchObject({
      type: "item.completed",
      data: {
        item: {
          type: "agent_message",
          content: [{ type: "text", text: "final answer" }],
        },
      },
    })
    const restored = await handlers.readSession({ sessionId })
    if (!restored.ok) throw new Error(restored.error.message)
    expect(restored.value.session.counts).toMatchObject({ items: 2, tools: 0 })
  })

  it("discards steering-preempted output without stale replay", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-discard-"))
    const store = new MemoryThreadStore()
    const entered = deferred<void>()
    const holdNext = deferred<void>()
    let calls = 0
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          provider: "faux",
          model: "faux",
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
          stream: async function* (request) {
            calls += 1
            if (calls === 1) {
              yield { type: "delta", text: "stale provisional output" }
              entered.resolve()
              await new Promise<void>((resolve) => {
                if (request.signal?.aborted) resolve()
                else
                  request.signal?.addEventListener("abort", () => resolve(), {
                    once: true,
                  })
              })
              yield { type: "cancelled" }
              return
            }
            await holdNext.promise
            yield {
              type: "response",
              response: {
                stopReason: ModelStopReason.EndTurn,
                content: [{ type: "text", text: "new output" }],
              },
            }
          },
        }),
    })
    const eventHub = createSessionEventHub()
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
      eventHub,
    })
    cleanups.push(async () => {
      holdNext.resolve()
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })
    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    const events: import("../../src/runtime/live-events.ts").LiveSessionEvent[] =
      []
    const subscription = eventHub.subscribe(sessionId, (delivery) => {
      if (delivery.kind === "transient") events.push(delivery.event)
    })
    cleanups.push(async () => subscription.close())
    const admitted = await handlers.admitInput({
      sessionId,
      requestId: "initial",
      content: createUserInput("start"),
    })
    if (!admitted.ok) throw new Error(admitted.error.message)
    await entered.promise
    const result = await handlers.steerInput({
      sessionId,
      requestId: "correction",
      expectedTurnId: "initial",
      content: createUserInput("change direction"),
    })
    expect(result.ok).toBe(true)
    await waitForValue(
      () =>
        events.some((event) => event.type === "item.discarded") || undefined,
    )
    const delta = events.find((event) => event.type === "assistant.delta")
    const discarded = events.find((event) => event.type === "item.discarded")
    expect(delta).toBeDefined()
    expect(discarded).toMatchObject({
      itemId: delta && "itemId" in delta ? delta.itemId : "missing",
    })
    if (delta === undefined || discarded === undefined)
      throw new Error("Missing output discard sequence")
    expect(events.indexOf(discarded)).toBeGreaterThan(events.indexOf(delta))
    expect(
      events.some(
        (event) =>
          event.type === "runtime.warning" && event.code === "model.retry",
      ),
    ).toBe(false)
    const replay: unknown[] = []
    const reconnect = eventHub.subscribe(sessionId, (delivery) => {
      if (delivery.kind === "transient") replay.push(delivery.event)
    })
    cleanups.push(async () => reconnect.close())
    expect(JSON.stringify(replay)).not.toContain("stale provisional output")
    holdNext.resolve()
  })

  it("publishes structured model retry diagnostics as a runtime warning", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-handler-retry-"))
    const store = new MemoryThreadStore()
    let attempt = 0
    const stream: StreamFn = async function* () {
      attempt += 1
      if (attempt === 1) {
        yield {
          type: "failure",
          failure: {
            kind: "server_error",
            stage: "response_headers",
            provider: "faux",
            wireApi: "faux",
            status: 503,
            message: "The model provider encountered a temporary server error.",
          },
        }
        return
      }
      yield {
        type: "response",
        response: {
          stopReason: ModelStopReason.EndTurn,
          content: [{ type: "text", text: "recovered" }],
        },
      }
    }
    const registry = createProviderRegistry({
      faux: createModelProvider({
        info: {
          id: "faux",
          wireApi: "faux",
          capabilities: {},
          retry: { sleep: async () => {}, random: () => 0 },
        },
        stream,
      }),
    })
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          modelClient: registry.createClient(),
          provider: "faux",
          model: "faux",
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const eventHub = createSessionEventHub()
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
      eventHub,
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })
    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    let warning: unknown
    const subscription = eventHub.subscribe(sessionId, (delivery) => {
      if (
        delivery.kind === "transient" &&
        delivery.event.type === "runtime.warning" &&
        delivery.event.code === "model.retry"
      ) {
        warning = delivery.event
      }
    })
    cleanups.push(async () => subscription.close())

    const admitted = await handlers.admitInput({
      sessionId,
      requestId: "request_retry_warning",
      content: inputFixture([{ type: "text" as const, text: "recover" }]),
    })
    if (!admitted.ok) throw new Error(admitted.error.message)
    await waitForValue(() => (warning === undefined ? undefined : true))

    expect(warning).toMatchObject({
      type: "runtime.warning",
      sessionId,
      code: "model.retry",
      details: {
        attempt: 1,
        nextAttempt: 2,
        maxAttempts: 8,
        kind: "server_error",
        status: 503,
      },
    })
  })

  it("admits a promoted attachment once into the replacement actor after closing a materialized Session", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-promote-reopen-"))
    const storageRoot = join(workspace, "store")
    const store = await createTestSessionStorage({ root: storageRoot })
    const promotionStarted = deferred<void>()
    const releasePromotion = deferred<void>()
    const rolloutAssets = createRolloutAssets(storageRoot, {
      withMutationLease: (rolloutId, mutate) =>
        store.withRolloutAssetMutation(rolloutId, mutate),
    })
    const promote = rolloutAssets.promoteAttachments.bind(rolloutAssets)
    rolloutAssets.promoteAttachments = async (...args) => {
      const promoted = await promote(...args)
      promotionStarted.resolve()
      await releasePromotion.promise
      return promoted
    }
    const provider = createFauxProvider([
      { content: [{ type: "text", text: "materialized" }] },
      { content: [{ type: "text", text: "image accepted" }] },
    ])
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: provider.stream,
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const eventHub = createSessionEventHub()
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
      rolloutAssets,
      eventHub,
    })
    cleanups.push(async () => {
      releasePromotion.resolve()
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })
    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    const published: { seq: number; type: string }[] = []
    const subscription = eventHub.subscribe(sessionId, (delivery) => {
      if (delivery.kind === "durable")
        published.push(
          ...delivery.events.map(({ seq, type }) => ({ seq, type })),
        )
    })
    cleanups.push(async () => subscription.close())
    const first = await handlers.admitInput({
      sessionId,
      requestId: "request_materialize",
      content: createUserInput("materialize first"),
    })
    if (!first.ok) throw new Error(first.error.message)
    await expect
      .poll(async () =>
        (await store.readThread(sessionId))?.rollout.some(
          ({ item }) => item.type === "turn_completed",
        ),
      )
      .toBe(true)
    const original = manager.getThread(sessionId)
    if (original === undefined) throw new Error("Missing original actor.")
    const rolloutId = original.snapshot().metadata.rolloutId
    const attachments = await rolloutAssets.importAttachmentBytes(
      rolloutId,
      "draft_reopen",
      [{ name: "screen.png", data: pngBytes() }],
    )
    const admission = handlers.admitInput({
      sessionId,
      requestId: "request_reopen_image",
      content: inputFixture([
        { type: "text", text: "inspect" },
        ...attachments.map((image) => ({ type: "image" as const, ...image })),
      ]),
    })
    await promotionStarted.promise
    expect(await handlers.closeSession({ sessionId })).toMatchObject({
      ok: true,
    })
    expect(original.status).toBe("shutdown")
    expect(manager.getThread(sessionId)).toBeUndefined()
    releasePromotion.resolve()
    const admitted = await admission
    if (!admitted.ok) throw new Error(admitted.error.message)
    if (!("inputId" in admitted.value))
      throw new Error("Expected idle input to start a Turn.")
    expect(manager.getThread(sessionId)).toBeDefined()
    expect(manager.getThread(sessionId)).not.toBe(original)
    await expect
      .poll(
        () => published.filter(({ type }) => type === "turn.completed").length,
      )
      .toBe(2)
    const stored = await store.readThread(sessionId)
    expect(provider.callCount).toBe(2)
    expect(new Set(published.map(({ seq }) => seq)).size).toBe(published.length)
    expect(
      stored?.rollout.filter(
        ({ item }) =>
          item.type === "turn_started" && item.turnId === admitted.value.turnId,
      ),
    ).toHaveLength(1)
    const inputs = stored?.rollout.flatMap(({ item }) =>
      item.type === "response_item" &&
      item.item.turnId === admitted.value.turnId &&
      item.item.item.role === "user"
        ? [item.item]
        : [],
    )
    expect(inputs).toHaveLength(1)
    expect(inputs?.[0]?.id).toBe(admitted.value.inputId)
    const image = messageContent(inputs?.[0]?.item)?.find(
      (block) => block.type === "image",
    )
    if (image?.type !== "image") throw new Error("Missing admitted image.")
    expect(image.file).toMatchObject({
      rolloutId,
      path: "attachments/requests/request_reopen_image/1.png",
    })
    await expect(
      rolloutAssets.read(requireStoredAssetSource(image.file)),
    ).resolves.toEqual(pngBytes())
  })

  it("promotes attachments into the physical rollout asset namespace", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-handler-assets-"))
    const store = new MemoryThreadStore()
    const threadId = "session_00000000-0000-4000-8000-000000000001"
    const rolloutId = "rollout_physical"
    const now = new Date().toISOString()
    await store.createThread({
      id: threadId,
      conversationId: threadId,
      createdAt: now,
      updatedAt: now,
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    await store.shutdownThread(threadId)
    store.reidentifyRollout(threadId, rolloutId)
    const rolloutDirectory = join(workspace, "files", rolloutId)
    await mkdir(rolloutDirectory, { recursive: true })
    await writeFile(join(rolloutDirectory, "rollout.jsonl"), "fixture\n")
    const rolloutAssets = createRolloutAssets(workspace, {
      async withMutationLease(candidate, mutate) {
        const owned = (await store.readThread(threadId))?.metadata.rolloutId
        if (owned !== candidate) {
          throw new Error(`Physical rollout ${candidate} is not owned.`)
        }
        return mutate()
      },
    })
    const attachments = await rolloutAssets.importAttachmentBytes(
      rolloutId,
      "draft_physical",
      [{ name: "screen.png", data: pngBytes() }],
    )
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: createFauxProvider([
            { content: [{ type: "text", text: "done" }] },
          ]).stream,
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
      rolloutAssets,
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })

    const invalid = await handlers.admitInput({
      sessionId: threadId,
      requestId: "request_invalid_rollout_asset",
      content: inputFixture([
        { type: "text" as const, text: "inspect" },
        {
          type: "image" as const,
          name: "screen.png",
          mediaType: "image/png",
          sizeBytes: 24,
          file: {
            rolloutId: "../escape",
            path: "attachments/staging/draft/1.png",
          },
        },
      ]),
    })
    expect(invalid).toMatchObject({
      ok: false,
      error: { code: "invalid_input" },
    })

    const admitted = await handlers.admitInput({
      sessionId: threadId,
      requestId: "request_physical_assets",
      content: inputFixture([
        { type: "text" as const, text: "inspect" },
        ...attachments.map((image) => ({ type: "image" as const, ...image })),
      ]),
    })
    if (!admitted.ok) throw new Error(admitted.error.message)
    await vi.waitFor(async () => {
      const stored = await store.readThread(threadId)
      const image = stored?.rollout.flatMap((record) =>
        record.item.type === "response_item" &&
        record.item.item.item.role === "user"
          ? record.item.item.item.content.filter(
              (block) => block.type === "image",
            )
          : [],
      )[0]
      expect(image).toMatchObject({ file: { rolloutId } })
    }, 10_000)
  })

  it("keeps a rejected prompt's draft image and removes its unused request copy", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-rejected-image-"))
    const store = new MemoryThreadStore()
    const rolloutAssets = createRolloutAssets(workspace, {
      async withMutationLease(_rolloutId, mutate) {
        return mutate()
      },
    })
    const hookRunner: HookRunner = {
      async dispose() {},
      async run(request) {
        return {
          continue: request.event !== HookEvent.UserPromptSubmit,
          additionalContext: [],
        }
      },
    }
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: createFauxProvider([
            { content: [{ type: "text", text: "unreachable" }] },
          ]).stream,
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
          hookRunner,
        }),
    })
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
      rolloutAssets,
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })
    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    const rolloutId = (await store.readThread(sessionId))?.metadata.rolloutId
    if (rolloutId === undefined) throw new Error("Missing rollout id.")
    await mkdir(join(workspace, "files", rolloutId), { recursive: true })
    const [draft] = await rolloutAssets.importAttachmentBytes(
      rolloutId,
      "draft_rejected",
      [{ name: "screen.png", data: pngBytes() }],
    )
    if (draft === undefined) throw new Error("Missing draft image.")
    const admitted = await handlers.admitInput({
      sessionId,
      requestId: "request_rejected_image",
      content: inputFixture([
        { type: "text" as const, text: "blocked" },
        { type: "image" as const, ...draft },
      ]),
    })
    if (!admitted.ok) throw new Error(admitted.error.message)
    await expect
      .poll(async () =>
        (await store.readThread(sessionId))?.rollout.some(
          ({ item }) =>
            item.type === "turn_completed" &&
            item.turnId === "request_rejected_image",
        ),
      )
      .toBe(true)
    await expect(rolloutAssets.read(draft.file)).resolves.toEqual(pngBytes())
    const replayed = await handlers.admitInput({
      sessionId,
      requestId: "request_rejected_image",
      content: inputFixture([
        { type: "text" as const, text: "blocked" },
        { type: "image" as const, ...draft },
      ]),
    })
    expect(replayed).toMatchObject({ ok: false, error: { code: "conflict" } })
    await expect(rolloutAssets.read(draft.file)).resolves.toEqual(pngBytes())
    await vi.waitFor(async () => {
      await expect(
        rolloutAssets.read({
          rolloutId,
          path: "attachments/requests/request_rejected_image/1.png",
        }),
      ).rejects.toMatchObject({ code: "ENOENT" })
    }, 10_000)
    expect(
      (await store.readThread(sessionId))?.rollout.some(
        ({ item }) =>
          item.type === "response_item" &&
          item.item.turnId === "request_rejected_image" &&
          item.item.item.role === "user",
      ),
    ).toBe(false)
  })

  it("returns reusable image references for steering interrupted before sampling", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-steer-assets-"))
    const store = new MemoryThreadStore()
    const started = deferred<void>()
    const release = deferred<void>()
    let calls = 0
    const stream: StreamFn = async function* () {
      calls += 1
      if (calls === 1) {
        started.resolve()
        await release.promise
      }
      yield {
        type: "response",
        response: {
          stopReason: ModelStopReason.EndTurn,
          content: [{ type: "text", text: "done" }],
        },
      }
    }
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream,
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const rolloutAssets = createRolloutAssets(workspace, {
      async withMutationLease(_rolloutId, mutate) {
        return mutate()
      },
    })
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
      rolloutAssets,
    })
    cleanups.push(async () => {
      release.resolve()
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })
    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id
    await mkdir(join(workspace, "files", sessionId), { recursive: true })
    await writeFile(
      join(workspace, "files", sessionId, "rollout.jsonl"),
      "fixture\n",
    )
    const draft = await rolloutAssets.importAttachmentBytes(
      sessionId,
      "draft_steer",
      [{ name: "original.png", data: pngBytes() }],
    )
    const first = await handlers.admitInput({
      sessionId,
      requestId: "request_active",
      content: inputFixture([{ type: "text" as const, text: "first" }]),
    })
    if (!first.ok) throw new Error(first.error.message)
    await started.promise

    const steered = await handlers.steerInput({
      sessionId,
      requestId: "request_image_steer",
      expectedTurnId: "request_active",
      content: inputFixture([
        { type: "text" as const, text: "inspect image" },
        ...draft.map((image) => ({ type: "image" as const, ...image })),
      ]),
    })
    if (!steered.ok) throw new Error(steered.error.message)
    expect(
      draftToEditorParts(steered.value.content).find(
        (part) => part.type === "image",
      )?.name,
    ).toBe("original.png")
    expect(
      requireStoredAssetSource(
        draftToEditorParts(steered.value.content).find(
          (part) => part.type === "image",
        )?.file,
      ).path,
    ).toContain("attachments/requests/")
    const promoted = draftToEditorParts(steered.value.content).find(
      (part) => part.type === "image",
    )
    if (promoted === undefined) throw new Error("Image was not promoted.")
    expect(await rolloutAssets.read(promoted.file)).toEqual(pngBytes())

    const interrupted = await handlers.cancelTurn({
      sessionId,
      turnId: "request_active",
    })
    if (!interrupted.ok) throw new Error(interrupted.error.message)
    release.resolve()
    await waitForValue(() =>
      manager.getThread(sessionId)?.status === "idle" ? true : undefined,
    )
    expect(await rolloutAssets.read(promoted.file)).toEqual(pngBytes())
    const retried = await handlers.queueInput({
      sessionId,
      requestId: "request_recovered_image",
      content: inputFixture([
        { type: "text" as const, text: "inspect image" },
        promoted,
      ]),
    })
    if (!retried.ok) throw new Error(retried.error.message)
    expect(retried.value.inputId).toMatch(/^input_/)
  })

  it("maps attachment ownership lost to concurrent deletion as not found", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-handler-race-"))
    const store = new MemoryThreadStore()
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: createFauxProvider([]).stream,
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const rolloutAssets = createRolloutAssets(workspace, {
      async withMutationLease(rolloutId) {
        throw createYakitoriError({
          code: YakitoriErrorCode.NotFound,
          message: `Physical rollout ${rolloutId} is not owned by a Thread.`,
          details: { rolloutId },
        })
      },
    })
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
      rolloutAssets,
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })
    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const rolloutId = created.value.session.id

    const admitted = await handlers.admitInput({
      sessionId: rolloutId,
      requestId: "request_deleted_during_promotion",
      content: inputFixture([
        { type: "text" as const, text: "inspect" },
        {
          type: "image" as const,
          name: "screen.png",
          mediaType: "image/png",
          sizeBytes: 24,
          file: {
            rolloutId,
            path: "attachments/staging/draft_deleted/1.png",
          },
        },
      ]),
    })

    expect(admitted).toMatchObject({ ok: false, error: { code: "not_found" } })
  })

  it("lists discoverable skills for a session, hiding disabled ones", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-handler-skills-"))
    const skillDirectory = join(workspace, ".agents", "skills", "template")
    await mkdir(skillDirectory, { recursive: true })
    await writeFile(
      join(skillDirectory, "SKILL.md"),
      "---\nname: Template Creator\ndescription: Makes templates\n---\nBody.\n",
    )
    const store = new MemoryThreadStore()
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: createFauxProvider([]).stream,
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const skillsLoader = createSkillsLoader()
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
      listSessionSkills: async ({ workingDirectory }) => {
        const discovered = await skillsLoader({
          workingDirectory,
          homeDir: workspace,
          userHomeDir: workspace,
        })
        return [
          ...discovered.skills,
          {
            name: "Disabled Skill",
            description: "Hidden",
            path: join(skillDirectory, "DISABLED.md"),
            scope: "repo" as const,
            enabled: false,
          },
        ]
      },
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await handlers.close()
      await rm(workspace, { recursive: true, force: true })
    })
    const created = await handlers.createSession({
      workingDirectory: workspace,
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)
    const sessionId = created.value.session.id

    const listed = await handlers.listSkills({ sessionId })

    if (!listed.ok) throw new Error(listed.error.message)
    expect(listed.value.skills).toEqual([
      {
        name: "Template Creator",
        description: "Makes templates",
        path: expect.stringContaining("SKILL.md"),
        scope: "repo",
      },
    ])
  })

  it("answers an empty skill list without discovery wired", async () => {
    const store = new MemoryThreadStore()
    const manager = new ThreadManager({
      store,
      createTurnProcessor: () =>
        createTurnProcessor({
          stream: createFauxProvider([]).stream,
          toolRegistry: createToolRegistry([]),
          loadProjectInstructions: async () => undefined,
        }),
    })
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
    })
    cleanups.push(async () => {
      await manager.shutdown()
      await handlers.close()
    })
    const created = await handlers.createSession({
      workingDirectory: "/tmp",
      mateId: "mate_test",
      mateRevisionId: "mate_revision_test",
    })
    if (!created.ok) throw new Error(created.error.message)

    const listed = await handlers.listSkills({
      sessionId: created.value.session.id,
    })
    if (!listed.ok) throw new Error(listed.error.message)
    expect(listed.value.skills).toEqual([])

    const missing = await handlers.listSkills({
      sessionId: "session_00000000-0000-0000-0000-000000000000",
    })
    expect(missing).toMatchObject({ ok: false, error: { code: "not_found" } })
  })
})

function pngBytes(): Buffer {
  const bytes = Buffer.alloc(24)
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).copy(bytes)
  bytes.writeUInt32BE(1, 16)
  bytes.writeUInt32BE(1, 20)
  return bytes
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((accept) => {
    resolve = accept
  })
  return { promise, resolve }
}
