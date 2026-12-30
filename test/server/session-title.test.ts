import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ThreadManager } from "../../src/core/thread-manager.ts"
import type {
  ModelRequest,
  ModelStreamEvent,
} from "../../src/runtime/models/model.ts"
import { createToolRegistry } from "../../src/runtime/tools/registry.ts"
import { createTurnProcessor } from "../../src/runtime/turn-processor.ts"
import { createThreadServerHandlers } from "../../src/server/handlers.ts"
import {
  createSessionTitleGenerator,
  resolveTitleTarget,
} from "../../src/server/session-title.ts"
import { MemoryThreadStore } from "../core/memory-thread-store.ts"
import { inputFixture } from "../fixtures/user-input.ts"
import { createFauxProvider } from "../support/faux-provider.ts"
import { waitForValue } from "../support/wait-for-value.ts"

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()))
})

function titleStream(title: string | (() => string)) {
  return vi.fn((_request: ModelRequest): AsyncIterable<ModelStreamEvent> => {
    const body = typeof title === "function" ? title() : title
    const events: ModelStreamEvent[] = [
      { type: "delta", text: body },
      {
        type: "response",
        response: {
          stopReason: "end_turn",
          content: [{ type: "text", text: body }],
        },
      },
    ]
    return (async function* () {
      yield* events
    })()
  })
}

describe("resolveTitleTarget", () => {
  it("never targets the faux provider", () => {
    expect(
      resolveTitleTarget({ provider: "faux", model: "scripted" }),
    ).toBeUndefined()
    expect(resolveTitleTarget(undefined)).toBeUndefined()
  })
})

async function sidebarTitle(
  store: MemoryThreadStore,
  sessionId: string,
): Promise<string | undefined> {
  const presentation = (await store.sidebar.presentation(sessionId)) as {
    title?: string
  }
  return presentation.title
}

describe("session title generator", () => {
  let store: MemoryThreadStore
  let sessionId: string

  beforeEach(async () => {
    store = new MemoryThreadStore()
    const created = await store.createThread({
      id: "thread_title_test",
      conversationId: "thread_title_test",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    sessionId = created.metadata.id
  })

  it("keeps a metadata title and never generates twice", async () => {
    const stream = titleStream('{"title":"Second title"}')
    const generator = createSessionTitleGenerator({
      sidebar: store.sidebar,
      stream,
      store,
    })
    generator.openSession(sessionId)
    await generator.generate({
      modelSelection: { provider: "kimi-code", model: "title-model" },
      sessionId,
      text: "first request",
    })
    expect(stream).toHaveBeenCalledOnce()
    generator.openSession(sessionId)
    await generator.generate({
      modelSelection: { provider: "kimi-code", model: "title-model" },
      sessionId,
      text: "second request",
    })
    expect(stream).toHaveBeenCalledOnce()
    expect(await sidebarTitle(store, sessionId)).toBe("Second title")
  })

  it("never overwrites a title the user set while generation was in flight", async () => {
    const stream = titleStream(() => {
      void store.sidebar.update({
        type: "session",
        sessionId,
        title: "User chosen name",
      })
      return '{"title":"Generated title"}'
    })
    const generator = createSessionTitleGenerator({
      sidebar: store.sidebar,
      stream,
      store,
    })
    generator.openSession(sessionId)
    await generator.generate({
      modelSelection: { provider: "kimi-code", model: "title-model" },
      sessionId,
      text: "some request",
    })
    expect(await sidebarTitle(store, sessionId)).toBe("User chosen name")
  })
})

describe("admitInput title trigger", () => {
  it("names only the first user input of an untitled session", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "yakitori-title-trigger-"))
    const store = new MemoryThreadStore()
    const provider = createFauxProvider([
      { content: [{ type: "text", text: "done" }] },
      { content: [{ type: "text", text: "done" }] },
      { content: [{ type: "text", text: "done" }] },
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
    const generated: string[] = []
    const completed = vi.fn()
    const handlers = createThreadServerHandlers({
      sidebar: store.sidebar,
      manager,
      store,
      onRootTurnCompleted: completed,
      sessionTitle: {
        async generate(input) {
          generated.push(input.text)
          await store.sidebar.update({
            type: "session",
            sessionId: input.sessionId,
            title: "Named once",
          })
        },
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
    for (const text of ["first request", "second request"]) {
      const admitted = await handlers.admitInput({
        sessionId,
        requestId: `request_${text.split(" ")[0]}`,
        content: inputFixture([{ type: "text" as const, text: text }]),
      })
      if (!admitted.ok) throw new Error(admitted.error.message)
      if (text === "first request") {
        await waitForValue(() =>
          manager.getThread(sessionId)?.status === "idle" ? true : undefined,
        )
      }
    }
    // Fire-and-forget generation lands without blocking admission.
    await vi.waitFor(() => {
      expect(generated).toEqual(["first request"])
    })
    expect(await sidebarTitle(store, sessionId)).toBe("Named once")
    await vi.waitFor(() =>
      expect(manager.getThread(sessionId)?.status).toBe("idle"),
    )
    const anchor = await handlers.sideAnchor({ sessionId })
    if (!anchor.ok) throw new Error(anchor.error.message)
    const draftId = `session_${crypto.randomUUID()}`
    const side = await handlers.forkSide({
      draftId,
      sourceSessionId: sessionId,
      anchor: anchor.value,
    })
    if (!side.ok) throw new Error(side.error.message)
    const sent = await handlers.admitInput({
      sessionId: draftId,
      requestId: "side-turn",
      content: inputFixture([{ type: "text", text: "child question" }]),
    })
    if (!sent.ok) throw new Error(sent.error.message)
    await vi.waitFor(() =>
      expect(completed).toHaveBeenCalledWith({
        sessionId: draftId,
        turnId: "side-turn",
        parentSessionId: sessionId,
        title: "Named once",
        preview: "done",
      }),
    )
    expect(generated).toEqual(["first request", "child question"])
  })
})
