import { createTestSessionStorage } from "../support/session-storage.ts"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, vi } from "vitest"
import { createSessionTitleGenerator } from "../../src/server/session-title.ts"

it("preserves a manual rename committed after the generated title's final read", async () => {
  const root = await mkdtemp(join(tmpdir(), "yakitori-title-race-"))
  const store = createTestSessionStorage({ root })
  const sessionId = "session_title_race"
  try {
    await store.createThread({
      id: sessionId,
      conversationId: sessionId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
    await store.persistThread(sessionId, "turn_start")
    const write = store.sidebar.update.bind(store.sidebar)
    const competing = createTestSessionStorage({ root })
    // Commit a genuine competing storage write after generation has finished
    // its last read, immediately before its write reaches the storage lock.
    vi.spyOn(store.sidebar, "update").mockImplementation(async (...args) => {
      await competing.sidebar.update({
        type: "session",
        sessionId,
        title: "Manual title",
      })
      return write(...args)
    })
    const generator = createSessionTitleGenerator({
      sidebar: store.sidebar,
      store,
      stream: async function* () {
        yield {
          type: "response",
          response: {
            stopReason: "end_turn",
            content: [{ type: "text", text: '{"title":"Automatic title"}' }],
          },
        }
      },
    })
    generator.openSession(sessionId)
    await generator.generate({
      modelSelection: { provider: "kimi-code", model: "title-model" },
      sessionId,
      text: "Fix login",
    })
    await generator.closeSession(sessionId)
    expect((await store.sidebar.presentation(sessionId)).title).toBe(
      "Manual title",
    )
    await store.shutdownThread(sessionId)
    const reopened = createTestSessionStorage({ root })
    expect((await reopened.sidebar.presentation(sessionId)).title).toBe(
      "Manual title",
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
