import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it, onTestFinished, vi } from "vitest"
import { SessionDatabase } from "../../src/core/session-database.ts"
import { ThreadManager } from "../../src/core/thread-manager.ts"
import type { EngineEvent } from "../../src/protocol/engine.ts"
import type { ApplicationResult } from "../../src/server/application-result.ts"
import { recordAuxiliaryUsage } from "../../src/server/auxiliary-usage.ts"
import { initializeAppStateDatabase } from "../../src/server/session-state-import.ts"
import { createThreadServerHandlers } from "../../src/server/handlers.ts"
import { InputQueue } from "../../src/server/input-queue.ts"
import { createSessionStorage } from "../../src/server/session-sidebar-store.ts"
import { createSqliteProjectStore } from "../../src/server/sqlite-project-store.ts"

const at = "2026-11-30T11:00:00.000Z"
const sessionId = (n: number) =>
  `session_00000000-0000-4000-8000-${String(n).padStart(12, "0")}`

function unwrap<T>(result: ApplicationResult<T>): T {
  if (!result.ok) throw new Error(result.error.message)
  return result.value
}

async function workbench(existing?: string) {
  const root =
    existing ?? (await mkdtemp(join(tmpdir(), "yakitori-session-workbench-")))
  const owner = await SessionDatabase.open(root)
  const db = owner.connection
  initializeAppStateDatabase(db, { rootDir: root, sessionStoreRoot: root })
  const projectStore = createSqliteProjectStore(db)
  const { store, sidebar } = await createSessionStorage(owner)
  await store.initialize()
  const manager = new ThreadManager({
    store,
    createTurnProcessor() {
      throw new Error("Directory reads must not launch a session.")
    },
  })
  const inputQueue = new InputQueue(":memory:")
  const handlers = createThreadServerHandlers({
    sidebar,
    store,
    manager,
    inputQueue,
    projectStore,
    workbenchDatabase: db,
  })
  async function close() {
    if (!db.isOpen) return
    await handlers.close()
    await manager.shutdown()
    inputQueue.close()
    await store.close()
    await owner.close()
  }
  onTestFinished(async () => {
    await close()
    if (existing === undefined) await rm(root, { recursive: true, force: true })
  })

  function external(
    n: number,
    options: {
      cwd?: string
      title?: string
      projectId?: string
      placement?: string
    } = {},
  ) {
    const id = sessionId(n)
    const { cwd = "/repo", ...rest } = options
    db.prepare(
      "INSERT INTO external_sessions(id,engine_id,data) VALUES(?,?,?)",
    ).run(
      id,
      "agy",
      JSON.stringify({
        id,
        engineId: "agy",
        binding: { engineId: "agy", engineSessionId: id, cwd },
        createdAt: Date.parse(at),
        updatedAt: Date.parse(at),
        ...rest,
      }),
    )
    return id
  }

  async function native(n: number, staged = false) {
    const id = sessionId(n)
    await store.createThread({
      id,
      conversationId: id,
      createdAt: at,
      updatedAt: at,
      title: "Mixed conversation",
    })
    if (!staged) await store.persistThread(id, "turn_start")
    return id
  }

  function append(id: string, ...events: EngineEvent[]) {
    let seq = Number(
      db
        .prepare(
          "SELECT max(seq) AS seq FROM external_events WHERE session_id=?",
        )
        .get(id)?.seq ?? 0,
    )
    for (const event of events) {
      seq++
      db.prepare(
        "INSERT INTO external_events(session_id,seq,data) VALUES(?,?,?)",
      ).run(
        id,
        seq,
        JSON.stringify({ seq, createdAt: Date.parse(at) + seq, event }),
      )
    }
    db.prepare(
      "UPDATE external_sessions SET data=json_set(data,'$.updatedAt',?) WHERE id=?",
    ).run(Date.parse(at) + seq, id)
  }
  async function list(
    input: Parameters<typeof handlers.listWorkbench>[0] = {},
  ) {
    return unwrap(await handlers.listWorkbench(input))
  }
  async function search(
    searchTerm: string,
    options: {
      archived?: boolean
      toolActivity?: boolean
      limit?: number
      cursor?: string | undefined
    } = {},
  ) {
    return unwrap(await handlers.searchWorkbench({ searchTerm, ...options }))
  }
  return {
    root,
    close,
    db,
    store,
    projectStore,
    sidebar,
    list,
    search,
    external,
    native,
    append,
  }
}

it("pages mixed sessions by user recency across background updates and sparse section positions", async () => {
  const { native, external, append, list, search, db, store, sidebar } =
    await workbench()
  const one = await native(1)
  const two = external(2, { title: "Mixed conversation" })
  const three = await native(3)
  const four = external(4, { title: "Mixed conversation" })
  const five = await native(5, true)
  const six = external(6, { title: "Mixed conversation" })
  external(7, { title: "Mixed conversation", placement: "side_chat" })
  let page = await list({ limit: 2 })
  expect(page.sessions.map((s) => s.id)).toEqual([six, four])

  // Both unseen sessions receive newer timestamps between page requests.
  // The sidebar must still return them exactly once. Search tracks updates.
  vi.useFakeTimers({ toFake: ["Date"] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  append(two, {
    type: "session.update",
    update: { sessionUpdate: "session_initialized" },
  })
  vi.setSystemTime(Date.parse(at) + 2)
  await recordAuxiliaryUsage(
    store,
    three,
    "session_title",
    { provider: "test", model: "title" },
    { inputTokens: 8, outputTokens: 1 },
  )
  page = await list({ limit: 2, cursor: page.nextCursor })
  expect(page.sessions.map((s) => s.id)).toEqual([three, two])
  page = await list({ limit: 2, cursor: page.nextCursor })
  expect(page.sessions.map((s) => s.id)).toEqual([one])
  expect(page.nextCursor).toBeUndefined()

  let found = await search("mixed", { limit: 2 })
  expect(found.data.map((row) => row.session.id)).toEqual([three, two])
  found = await search("mixed", { limit: 2, cursor: found.nextCursor })
  expect(found.data.map((row) => row.session.id)).toEqual([six, four])
  found = await search("mixed", { limit: 2, cursor: found.nextCursor })
  expect(found.data.map((row) => row.session.id)).toEqual([one])
  expect(found.nextCursor).toBeUndefined()

  await store.persistThread(five, "turn_start")
  expect((await list({ limit: 2 })).sessions.map((row) => row.id)).toEqual([
    six,
    five,
  ])

  db.prepare("INSERT INTO external_requests VALUES(?,?,?)").run(
    four,
    "request_4",
    JSON.stringify({ status: "terminal", turnId: "turn_4" }),
  )
  append(four, {
    type: "input.submitted",
    requestId: "request_4",
    turnId: "turn_4",
    text: "Continue",
  })
  vi.setSystemTime(Date.parse(at) + 3)
  await store.appendItems(three, [
    {
      type: "response_item",
      item: {
        id: "input_3",
        turnId: "turn_3",
        createdAt: new Date().toISOString(),
        item: { role: "user", content: [{ type: "text", text: "Continue" }] },
      },
    },
  ])
  await store.flushThread(three)
  expect((await list({ limit: 2 })).sessions.map((row) => row.id)).toEqual([
    three,
    four,
  ])

  const put = db.prepare(
    "INSERT INTO sidebar_entries(thread_id,section_id,section_position) VALUES(?,'pinned',?)",
  )
  // The largest valid position still sorts ahead of unranked entries.
  put.run(one, Number.MAX_SAFE_INTEGER)
  put.run(two, Number.MAX_SAFE_INTEGER)
  put.run(three, null)
  put.run(four, null)
  put.run(six, 3)
  page = await list({ sectionId: "pinned", limit: 2 })
  expect(page.sessions.map((s) => s.id)).toEqual([six, one])
  page = await list({ sectionId: "pinned", limit: 2, cursor: page.nextCursor })
  expect(page.sessions.map((s) => s.id)).toEqual([two, three])
  page = await list({ sectionId: "pinned", limit: 2, cursor: page.nextCursor })
  expect(page.sessions.map((s) => s.id)).toEqual([four])
  expect(page.nextCursor).toBeUndefined()

  // Adding a member assigns positions to the unranked tail in visible order.
  await sidebar.update({
    type: "move-session",
    sessionId: five,
    sectionId: "pinned",
  })
  page = await list({ sectionId: "pinned" })
  expect(page.sessions.map((s) => s.id)).toEqual([
    six,
    one,
    two,
    three,
    four,
    five,
  ])
})

it("assigns an old cwd only to one exact project root and keeps deleted explicit ownership unassigned", async () => {
  const { list, external, projectStore } = await workbench()
  const old = external(1)
  const nested = external(2, { cwd: "/repo/sub" })
  const first = (
    await projectStore.createProject({ name: "First", roots: ["/repo"] })
  ).project
  const bound = external(3, { projectId: first.id })
  expect(
    (await list({ projectId: first.id })).sessions.map((s) => s.id),
  ).toEqual([bound, old])
  expect(
    (await list()).sessions.find((s) => s.id === nested)?.projectId,
  ).toBeUndefined()
  const other = (
    await projectStore.createProject({ name: "Other", roots: ["/repo"] })
  ).project
  expect(
    (await list()).sessions.find((s) => s.id === old)?.projectId,
  ).toBeUndefined()
  expect((await list({ projectId: other.id })).sessions).toEqual([])
  await projectStore.deleteProject(first.id)
  expect((await list({ projectId: first.id })).sessions).toEqual([])
  expect(
    (await list({ projectId: other.id })).sessions.map((s) => s.id),
  ).toEqual([old])
  expect(
    (await list()).sessions.find((s) => s.id === bound)?.projectId,
  ).toBeUndefined()
})

const chunk = (
  text: string,
  turnId = "turn_a",
  messageId?: string,
): EngineEvent => ({
  type: "session.update",
  turnId,
  update: {
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
    ...(messageId ? { messageId } : {}),
  },
})

it("searches the displayed title and authored text of archived sessions without joining separate messages", async () => {
  const { external, append, search, sidebar } = await workbench()
  const id = external(1, { title: "Engine title" })
  await sidebar.update({
    type: "session",
    sessionId: id,
    title: "My chosen title",
    archived: true,
  })
  append(id, chunk("micro"), {
    type: "message.delta",
    turnId: "turn_a",
    channel: "assistant",
    text: "micro",
  })
  expect((await search("micro", { archived: true })).data[0]?.snippet).toBe(
    "micro",
  )
  append(id, chunk("scope"))
  expect((await search("microscope", { archived: false })).data).toEqual([])
  expect((await search("microscope")).data[0]).toMatchObject({
    session: { id, archived: true },
    snippet: "microscope",
  })
  expect(
    (await search("MICROSCOPE", { archived: true })).data[0]?.snippet,
  ).toBe("microscope")
  expect(
    (await search("chosen", { archived: true })).data[0]?.session.title,
  ).toBe("My chosen title")
  expect((await search("Engine title", { archived: true })).data).toEqual([])
  // The duplicate immediately follows its raw chunk, across a search/checkpoint.
  append(id, {
    type: "message.delta",
    turnId: "turn_a",
    channel: "assistant",
    text: "scope",
  })
  expect((await search("scopescope", { archived: true })).data).toEqual([])
  append(
    id,
    chunk("left", "turn_a", "message1"),
    chunk("right", "turn_a", "message2"),
  )
  expect((await search("leftright", { archived: true })).data).toEqual([])
  append(
    id,
    chunk("front"),
    {
      type: "permission.requested",
      turnId: "turn_a",
      requestId: "permission",
      description: "May I?",
      options: [],
    },
    chunk("back"),
  )
  expect((await search("frontback", { archived: true })).data).toEqual([])
  append(id, chunk("separate", "turn_b"))
  expect((await search("backseparate", { archived: true })).data).toEqual([])
})

it("retains only the latest replay and searchable tool output across incremental catchup", async () => {
  const { external, append, search } = await workbench()
  const id = external(1)
  function replay(update: Record<string, unknown>): EngineEvent {
    return { type: "session.update", replayed: true, update }
  }
  const historyChunk = (text: string) =>
    replay({
      sessionUpdate: "user_message_chunk",
      messageId: "history",
      content: { type: "text", text },
    })
  const initialized: EngineEvent = {
    type: "session.update",
    update: { sessionUpdate: "session_initialized" },
  }
  const tool = (
    kind: string,
    fields: Record<string, unknown>,
  ): EngineEvent => ({
    type: "session.update",
    turnId: "turn_a",
    update: { sessionUpdate: kind, toolCallId: "tool", ...fields },
  })
  append(
    id,
    historyChunk("obsolete"),
    replay({
      sessionUpdate: "tool_call",
      toolCallId: "old",
      title: "old replay tool",
    }),
    initialized,
    chunk("preserved live"),
  )
  expect((await search("obsolete")).data).toHaveLength(1)
  expect(
    (await search("old replay tool", { toolActivity: true })).data,
  ).toHaveLength(1)
  append(id, historyChunk("newly "))
  expect((await search("obsolete")).data).toEqual([])
  expect(
    (await search("old replay tool", { toolActivity: true })).data,
  ).toEqual([])
  append(
    id,
    historyChunk("loaded"),
    initialized,
    tool("tool_call", {
      title: "Build",
      rawInput: { CommandLine: "npm test" },
      rawOutput: { output: "Partial output" },
    }),
  )
  expect((await search("newly loaded")).data[0]?.snippet).toBe("newly loaded")
  expect((await search("preserved live")).data).toHaveLength(1)
  expect((await search("Partial", { toolActivity: true })).data).toHaveLength(1)
  append(
    id,
    tool("tool_call_update", { rawOutput: { output: "Final output" } }),
  )
  expect((await search("Partial", { toolActivity: true })).data).toEqual([])
  expect((await search("Final output")).data).toEqual([])
  expect(
    (await search("Final output", { toolActivity: true })).data,
  ).toHaveLength(1)
  expect((await search("npm test", { toolActivity: true })).data).toHaveLength(
    1,
  )
})

it("resumes the committed index after reopening and renders a Markdown link split over legacy chunks", async () => {
  const original = await workbench()
  const id = original.external(1)
  original.append(
    id,
    { type: "turn.status", turnId: "foreground", status: "running" },
    {
      type: "session.update",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Read [the " },
      },
    },
  )
  expect((await original.search("Read")).data).toHaveLength(1)
  await original.close()
  const reopened = await workbench(original.root)
  reopened.append(
    id,
    {
      type: "message.delta",
      channel: "assistant",
      turnId: "foreground",
      text: "Read [the ",
    },
    {
      type: "session.update",
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: "manual](https://invisible.example) now",
        },
      },
    },
  )
  expect((await reopened.search("read the manual now")).data[0]?.snippet).toBe(
    "Read the manual now",
  )
  expect((await reopened.search("invisible.example")).data).toEqual([])
  expect((await reopened.search("Read [the")).data).toEqual([])
})
