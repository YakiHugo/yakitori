import { createTestSessionStorage } from "../support/session-storage.ts"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it } from "vitest"
import type { JsonlThreadStore } from "../../src/core/jsonl-thread-store.ts"
import {
  type CreateThreadMetadata,
  PersistContext,
} from "../../src/core/thread-store.ts"

const roots: string[] = []
afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  )
})

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "yakitori-navigation-"))
  roots.push(root)
  const store = createTestSessionStorage({ root })
  await store.initialize()
  return { root, store }
}
async function save(
  store: JsonlThreadStore,
  id: string,
  extra: Partial<CreateThreadMetadata> = {},
) {
  await store.createThread({
    id,
    conversationId: "shared_history",
    title: "needle",
    createdAt: "2026-09-13T00:00:00Z",
    updatedAt: "2026-09-13T00:00:00Z",
    ...extra,
  })
  await store.persistThread(id, PersistContext.TurnStart)
  await store.shutdownThread(id)
}

describe("session navigation persistence", () => {
  it("preserves each section created concurrently on the same sidebar", async () => {
    const { root, store } = await setup()
    const names = Array.from({ length: 12 }, (_, index) => `Section ${index}`)
    await Promise.all(
      names.map((name) =>
        store.sidebar.update({ type: "create-section", name }),
      ),
    )
    await store.close()
    const reopened = createTestSessionStorage({ root })
    try {
      expect(
        (await reopened.sidebar.read()).sections
          .map((section) => section.name)
          .sort(),
      ).toEqual(names.sort())
    } finally {
      await reopened.close()
    }
  })

  it.each([
    "invalid JSON",
    "unsupported fields",
  ])("keeps healthy sessions usable alongside metadata with %s", async (invalid) => {
    const { root, store } = await setup()
    await save(store, "session_healthy")
    await save(store, "session_invalid")
    await store.sidebar.update({
      type: "session",
      sessionId: "session_healthy",
      title: "Healthy conversation",
      sectionId: "pinned",
    })
    const path = join(root, "threads", "session_invalid.json")
    const saved = JSON.parse(await readFile(path, "utf8")) as Record<
      string,
      unknown
    >
    const contents =
      invalid === "invalid JSON"
        ? '{"id":'
        : JSON.stringify({ ...saved, unsupportedField: true })
    await writeFile(path, contents)

    const restarted = createTestSessionStorage({ root })
    expect(
      await restarted.sidebar.presentation("session_healthy"),
    ).toMatchObject({
      title: "Healthy conversation",
      sectionId: "pinned",
    })
    const renamed = await restarted.sidebar.update({
      type: "session",
      sessionId: "session_healthy",
      title: "Renamed conversation",
    })
    expect(renamed.entries.session_healthy?.title).toBe("Renamed conversation")
    const found = await restarted.sidebar.searchSessions({
      searchTerm: "Renamed",
      limit: 10,
    })
    expect(found.matches.map(({ summary }) => summary.id)).toEqual([
      "session_healthy",
    ])
    await expect(
      restarted.readThreadMetadata("session_invalid"),
    ).rejects.toThrow("invalid metadata")
    expect(await readFile(path, "utf8")).toBe(contents)
  })

  it("reads one session's presentation independently while surfacing navigation I/O failures", async () => {
    const { root, store } = await setup()
    await save(store, "session_healthy")
    await store.sidebar.update({
      type: "session",
      sessionId: "session_healthy",
      title: "Healthy conversation",
    })
    await mkdir(join(root, "threads", "session_unreadable.json"))

    expect(await store.sidebar.presentation("session_healthy")).toEqual({
      title: "Healthy conversation",
    })
    await expect(
      store.sidebar.searchSessions({
        searchTerm: "Healthy",
        limit: 10,
      }),
    ).rejects.toMatchObject({ code: "EISDIR" })
  })

  it("filters agent threads before list and search pagination while preserving explicit forks", async () => {
    const { store } = await setup()
    await save(store, "session_a")
    await save(store, "session_b", { parentThreadId: "session_a" })
    await save(store, "session_z", {
      parentThreadId: "session_a",
      metadata: { agent: { kind: "subagent" } },
    })
    const first = await store.sidebar.listSessions({ limit: 1 })
    expect(first.threads.map((thread) => thread.id)).toEqual(["session_b"])
    if (!first.nextCursor) throw new Error("Missing list cursor")
    const second = await store.sidebar.listSessions({
      limit: 1,
      cursor: first.nextCursor,
    })
    expect(second.threads.map((thread) => thread.id)).toEqual(["session_a"])
    expect(second.nextCursor).toBeUndefined()
    const search = await store.sidebar.searchSessions({
      searchTerm: "needle",
      limit: 1,
    })
    expect(search.matches.map(({ summary }) => summary.id)).toEqual([
      "session_b",
    ])
    if (!search.nextCursor) throw new Error("Missing search cursor")
    const more = await store.sidebar.searchSessions({
      searchTerm: "needle",
      limit: 1,
      cursor: search.nextCursor,
    })
    expect(more.matches.map(({ summary }) => summary.id)).toEqual(["session_a"])
    expect(more.nextCursor).toBeUndefined()
    expect((await store.listThreads()).threads).toHaveLength(3)
    expect(await store.readThread("session_z")).toBeDefined()
  })
})

it("keeps names, section membership and archive state across reverts, restarts and search rebuilds", async () => {
  const { root, store } = await setup()
  await save(store, "session_original")
  await save(store, "session_other")
  await store.sidebar.update({
    type: "session",
    sessionId: "session_original",
    title: "Renamed conversation",
    sectionId: "pinned",
  })
  await revertSavedSession(store, "session_original")
  await store.sidebar.update({
    type: "session",
    sessionId: "session_original",
    archived: true,
  })
  const restarted = createTestSessionStorage({ root })
  expect(
    (await restarted.sidebar.listSessions({ limit: 1 })).threads.map(
      (s) => s.id,
    ),
  ).toEqual(["session_other"])
  const archived = await restarted.sidebar.listSessions({
    archived: true,
    sectionId: "pinned",
  })
  expect(archived.threads).toMatchObject([
    {
      id: "session_original",
      title: "Renamed conversation",
      sectionId: "pinned",
      archived: true,
    },
  ])
  expect(
    (
      await restarted.sidebar.searchSessions({
        searchTerm: "Renamed",
        limit: 1,
      })
    ).matches,
  ).toEqual([])
  const found = await restarted.sidebar.searchSessions({
    archived: true,
    searchTerm: "Renamed",
    limit: 1,
  })
  expect(found.matches).toMatchObject([
    {
      summary: { id: "session_original", title: "Renamed conversation" },
      snippet: "Renamed conversation",
    },
  ])
  expect(
    (
      await restarted.sidebar.searchSessions({
        archived: true,
        searchTerm: "needle",
        limit: 1,
      })
    ).matches,
  ).toEqual([])
  await restarted.sidebar.update({
    type: "session",
    sessionId: "session_original",
    archived: false,
  })
  expect(
    (await restarted.sidebar.listSessions({ sectionId: "pinned" })).threads.map(
      (s) => s.id,
    ),
  ).toEqual(["session_original"])
  expect(
    (await restarted.sidebar.listSessions({ sectionId: null })).threads.map(
      (s) => s.id,
    ),
  ).toEqual(["session_other"])
})

it("persists independent section identities and returns members to default when a section is removed", async () => {
  const { root, store } = await setup()
  await save(store, "session_a")
  const other = createTestSessionStorage({ root })
  await Promise.all([
    store.sidebar.update({ type: "create-section", name: "Work" }),
    other.sidebar.update({ type: "create-section", name: "Research" }),
  ])
  const sections = (await store.sidebar.read()).sections
  expect(sections.map((s) => s.name).sort()).toEqual(["Research", "Work"])
  const sectionId = sections[0]?.id
  if (!sectionId) throw new Error("Missing section")
  await store.sidebar.update({
    type: "session",
    sessionId: "session_a",
    sectionId,
  })
  await other.sidebar.update({
    type: "rename-section",
    sectionId,
    name: "Renamed group",
  })
  await store.sidebar.update({
    type: "reorder-sections",
    sectionIds: sections.map((s) => s.id).reverse(),
  })
  expect((await other.sidebar.read()).sections.map((s) => s.id)).toEqual(
    sections.map((s) => s.id).reverse(),
  )
  expect(
    (await other.sidebar.listSessions({ sectionId })).threads,
  ).toHaveLength(1)
  await other.sidebar.update({ type: "delete-section", sectionId })
  const restarted = createTestSessionStorage({ root })
  expect(
    (await restarted.sidebar.listSessions({ sectionId: null })).threads.map(
      (s) => s.id,
    ),
  ).toEqual(["session_a"])
  expect(await restarted.readThread("session_a")).toBeDefined()
  await expect(
    restarted.sidebar.update({
      type: "delete-section",
      sectionId: "pinned",
    }),
  ).rejects.toThrow("Custom section does not exist")
})

it("pages a manual section order without rollout changes shifting the boundary", async () => {
  const { store, root } = await setup()
  for (const id of ["session_a", "session_b", "session_c", "session_d"])
    await save(store, id)
  for (const id of ["session_d", "session_c", "session_b", "session_a"])
    await store.sidebar.update({
      type: "move-session",
      sessionId: id,
      sectionId: "pinned",
    })
  const first = await store.sidebar.listSessions({
    sectionId: "pinned",
    limit: 2,
  })
  expect(first.threads.map((thread) => thread.id)).toEqual([
    "session_d",
    "session_c",
  ])
  if (!first.nextCursor) throw new Error("Missing ordered cursor")
  await revertSavedSession(store, "session_c")
  const reopened = createTestSessionStorage({ root })
  const second = await reopened.sidebar.listSessions({
    sectionId: "pinned",
    limit: 2,
    cursor: first.nextCursor,
  })
  expect(second.threads.map((thread) => thread.id)).toEqual([
    "session_b",
    "session_a",
  ])
  expect(second.nextCursor).toBeUndefined()
  expect(
    (await reopened.sidebar.listSessions({ sectionId: "pinned" })).threads.map(
      (thread) => thread.id,
    ),
  ).toEqual(["session_d", "session_c", "session_b", "session_a"])
  await reopened.sidebar.update({
    type: "move-session",
    sessionId: "session_a",
    sectionId: "pinned",
    beforeSessionId: "session_d",
  })
  expect(
    (await reopened.sidebar.listSessions({ sectionId: "pinned" })).threads.map(
      (thread) => thread.id,
    ),
  ).toEqual(["session_a", "session_d", "session_c", "session_b"])
  const before = await reopened.sidebar.read()
  await expect(
    reopened.sidebar.update({
      type: "move-session",
      sessionId: "session_b",
      sectionId: "pinned",
      beforeSessionId: "session_missing",
    }),
  ).rejects.toThrow("destination conversation changed")
  expect(await reopened.sidebar.read()).toEqual(before)
})

async function revertSavedSession(store: JsonlThreadStore, id: string) {
  const prior = await store.resumeThread(id)
  if (prior === undefined) throw new Error("Missing saved session.")
  await store.appendItems(id, [
    {
      type: "turn_started",
      turnId: "turn_discarded",
      inputItemId: "input_discarded",
    },
    { type: "turn_completed", turnId: "turn_discarded", outcome: "completed" },
  ])
  await store.shutdownThread(id)
  const reverted = await store.revertThread({
    threadId: id,
    beforeTurnId: "turn_discarded",
    expectedRolloutId: prior.metadata.rolloutId,
  })
  expect(reverted.thread.metadata.id).toBe(id)
  expect(reverted.thread.metadata.rolloutId).not.toBe(prior.metadata.rolloutId)
  await store.shutdownThread(id)
}

it("renumbers exhausted section positions without changing the requested order", async () => {
  const { store, root } = await setup()
  await save(store, "session_a")
  await save(store, "session_b")
  await store.sidebar.update({
    type: "move-session",
    sessionId: "session_a",
    sectionId: "pinned",
  })
  await store.sidebar.update({
    type: "move-session",
    sessionId: "session_b",
    sectionId: "pinned",
  })
  for (let i = 0; i < 25; i++) {
    await store.sidebar.update({
      type: "move-session",
      sessionId: i % 2 === 0 ? "session_a" : "session_b",
      sectionId: "pinned",
      beforeSessionId: i % 2 === 0 ? "session_b" : "session_a",
    })
  }
  const reopened = createTestSessionStorage({ root })
  expect(
    (await reopened.sidebar.listSessions({ sectionId: "pinned" })).threads.map(
      (thread) => thread.id,
    ),
  ).toEqual(["session_a", "session_b"])
})
