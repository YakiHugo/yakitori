import "./setup-store-environment.ts"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { inputRecoveryMemory } from "../../src/gui/input-recovery-memory.ts"
import { ApiRequestError } from "../../src/gui/lib/rpc-client.ts"
import {
  useSessionStore,
  useSidebarStore,
} from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { sidebarLists } from "../../src/gui/store/sidebar-store.ts"
import { useWorkspaceStore } from "../../src/gui/store/workspace-store.ts"
import { createEventEnvelope, EventType } from "../../src/kernel/events.ts"
import type {
  ApiSessionDetail,
  ApiSessionSummary,
} from "../../src/protocol/application.ts"
import type { SessionSidebar } from "../../src/protocol/sidebar.ts"
import { FakeRpcClient } from "../gui/fake-rpc-client.ts"
import {
  setTestRendererState,
  sidebarFixture,
} from "../support/renderer-state-fixture.ts"

const fakeRef = vi.hoisted(() => ({
  current: undefined as unknown as FakeRpcClient,
}))

vi.mock("../../src/gui/lib/rpc-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/gui/lib/rpc-client.ts")>()),
  getAppRpcClient: () => fakeRef.current,
}))

const session: ApiSessionDetail = {
  id: "session_1",
  rolloutId: "rollout_1",
  conversationId: "conversation_1",
  seq: 1,
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
  active: true,
  status: "working",
  activeTurnId: "turn_1",
  pendingInputs: [],
  pendingPermissions: [],
  counts: {
    inputs: 1,
    pendingInputs: 0,
    turns: 1,
    items: 0,
    permissions: 0,
    tools: 0,
  },
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

function sessionSummary(
  patch: Partial<ApiSessionSummary> = {},
): ApiSessionSummary {
  return {
    id: session.id,
    rolloutId: session.rolloutId,
    conversationId: session.conversationId,
    seq: session.seq,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    ...patch,
  }
}

function firstRow() {
  return sidebarLists(useSidebarStore.getState())[""]?.sessions[0]
}

function completeItem(stream = fakeRef.current.streams[0]) {
  stream?.emitEvent(
    createEventEnvelope({
      sessionId: stream.sessionId,
      seq: 2,
      createdAt: "2026-11-03T00:00:00.000Z",
      event: {
        type: EventType.ItemCompleted,
        data: {
          turnId: "turn_1",
          item: { type: "reasoning", itemId: "reasoning_1", text: "Checking" },
        },
      },
    }),
  )
}

async function boot(sessions: ApiSessionSummary[] = [session]) {
  fakeRef.current.respond = (method) => {
    if (method === "provider/list") return { accounts: [], providers: [] }
    if (method === "project/list") return { projects: [] }
    if (method === "workbench/list") return { sessions, nextCursor: "page_2" }
    if (method === "session/skills") return { skills: [] }
    throw new ApiRequestError("not found", "not_found")
  }
  await useSessionStore.getState().boot()
}

beforeEach(() => {
  globalThis.localStorage.clear()
  inputRecoveryMemory.clear()
  fakeRef.current = new FakeRpcClient()
  setTestRendererState(
    { ...useSessionStore.getInitialState(), ...createInitialSessionState() },
    true,
  )
  useWorkspaceStore.setState(useWorkspaceStore.getInitialState(), true)
  useSessionStore.setState({ apiBase: "http://api.test" })
})

describe("sidebar status authority", () => {
  it("keeps authoritative inactivity when output advances a stale active snapshot", async () => {
    await boot()
    fakeRef.current.streams[0]?.emitSnapshot({ session })
    fakeRef.current.respond = () => sessionSummary({ status: "failed" })
    fakeRef.current.emitSidebarChanged({ sessionId: session.id })
    await vi.waitFor(() => expect(firstRow()?.status).toBe("failed"))

    completeItem()

    expect(firstRow()).toMatchObject({
      active: false,
      status: "failed",
      seq: 2,
    })
  })

  it("ignores an older status read that finishes after a newer notification", async () => {
    await boot()
    const older = deferred<ApiSessionSummary>()
    const newer = deferred<ApiSessionSummary>()
    let reads = 0
    fakeRef.current.respond = () =>
      ++reads === 1 ? older.promise : newer.promise
    fakeRef.current.emitSidebarChanged({ sessionId: session.id })
    fakeRef.current.emitSidebarChanged({ sessionId: session.id })
    newer.resolve(sessionSummary({ active: true, status: "working" }))
    await vi.waitFor(() =>
      expect(fakeRef.current.requestsFor("session/summary")).toHaveLength(2),
    )
    older.resolve(sessionSummary({ active: true, status: "waiting" }))
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(firstRow()?.status).toBe("working")
  })

  it("keeps a newer permission status when a list response arrives late", async () => {
    await boot()
    const staleList = deferred<{ sessions: ApiSessionSummary[] }>()
    fakeRef.current.respond = (method) =>
      method === "workbench/list"
        ? staleList.promise
        : sessionSummary({ active: true, status: "waiting" })
    const loading = useSidebarStore.getState().loadSessions(undefined)
    fakeRef.current.emitSidebarChanged({ sessionId: session.id })
    await vi.waitFor(() => expect(firstRow()?.status).toBe("waiting"))
    staleList.resolve({ sessions: [session] })
    await loading

    expect(firstRow()?.status).toBe("waiting")
  })

  it("preserves a pending permission when activity announces the running turn", async () => {
    await boot([{ ...session, active: false, status: "waiting" }])
    fakeRef.current.emitSessionActivity([session.id])
    expect(firstRow()).toMatchObject({ active: true, status: "waiting" })
  })

  it("keeps sessions/activity received while an older idle page is in flight", async () => {
    const idle = sessionSummary({ active: false, status: "idle" })
    await boot([idle])
    const requested = deferred<void>()
    const stale = deferred<{ sessions: ApiSessionSummary[] }>()
    fakeRef.current.respond = (method) => {
      if (method !== "workbench/list")
        throw new ApiRequestError("not found", "not_found")
      requested.resolve()
      return stale.promise
    }
    const loading = useSidebarStore.getState().loadSessions(undefined)
    await requested.promise
    try {
      fakeRef.current.emitSessionActivity([idle.id])
      expect(firstRow()).toMatchObject({ active: true, status: "working" })
    } finally {
      stale.resolve({ sessions: [idle] })
    }
    expect(await loading).toBe(true)
    expect(firstRow()).toMatchObject({ active: true, status: "working" })
  })

  it("moves a project row only on new user input, across output, title and unrelated ACP updates", async () => {
    const a = {
      ...session,
      id: "A",
      rolloutId: "rollout_A",
      conversationId: "conversation_A",
      projectId: "P",
      sidebarAt: "2026-11-02T00:00:00.000Z",
      updatedAt: "2026-11-02T00:00:00.000Z",
    }
    const b = {
      ...session,
      id: "B",
      projectId: "P",
      title: "Original title",
      sidebarAt: session.createdAt,
    }
    await boot([a, b])
    await useSidebarStore.getState().loadSessions("P")
    const projectIds = () => useSidebarStore.getState().sessionPages.P?.ids
    expect(projectIds()).toEqual(["A", "B"])
    await useSessionStore.getState().selectSession(b.id)
    const stream = fakeRef.current.streams.findLast(
      (source) => source.sessionId === b.id && !source.closed,
    )
    if (!stream) throw new Error("Missing stream for B")
    stream.emitSnapshot({ session: b })
    completeItem(stream)
    const row = () => useSidebarStore.getState().sessionsById.get(b.id)
    expect(row()).toMatchObject({
      seq: 2,
      updatedAt: "2026-11-03T00:00:00.000Z",
    })
    expect(projectIds()).toEqual(["A", "B"])

    const renamed = {
      ...b,
      seq: 3,
      title: "Updated title",
      updatedAt: "2026-11-04T00:00:00.000Z",
    }
    fakeRef.current.respond = () => renamed
    fakeRef.current.emitSidebarChanged({ sessionId: b.id })
    await vi.waitFor(() => expect(row()?.title).toBe("Updated title"))
    expect(projectIds()).toEqual(["A", "B"])

    fakeRef.current.emitEngineSummary({
      id: "C",
      engineId: "acp",
      projectId: "Q",
      cwd: "/other",
      createdAt: Date.parse(session.createdAt),
      updatedAt: Date.parse(renamed.updatedAt),
    })
    expect(useSidebarStore.getState().sessionsById.has("C")).toBe(true)
    expect(projectIds()).toEqual(["A", "B"])

    const sentAt = "2026-11-05T00:00:00.000Z"
    fakeRef.current.respond = () => ({
      ...renamed,
      seq: 5,
      sidebarAt: sentAt,
      updatedAt: sentAt,
    })
    fakeRef.current.emitSidebarChanged({ sessionId: b.id })
    await vi.waitFor(() => expect(projectIds()).toEqual(["B", "A"]))
    expect(firstRow()).toMatchObject({
      id: "B",
      title: "Updated title",
      sidebarAt: sentAt,
      updatedAt: sentAt,
      active: true,
      status: "working",
    })
  })

  it("retains the pin, title and side activity received while opening a conversation", async () => {
    await boot()
    const side = {
      id: "side",
      rolloutId: "side_1",
      running: true,
      updatedAt: session.updatedAt,
    }
    fakeRef.current.emitSidebarChanged({
      sessionId: session.id,
      sidebar: {
        sections: [],
        entries: { [session.id]: { sectionId: "pinned", title: "Pinned" } },
      },
    })
    fakeRef.current.respond = () =>
      sessionSummary({ sideChats: [side], status: "waiting" })
    fakeRef.current.emitSidebarChanged({ sessionId: session.id })
    await vi.waitFor(() => expect(firstRow()?.status).toBe("waiting"))
    fakeRef.current.streams[0]?.emitSnapshot({ session })
    expect(firstRow()).toMatchObject({
      sectionId: "pinned",
      title: "Pinned",
      sideChats: [side],
      status: "waiting",
    })
    expect(useSessionStore.getState().selectedSession).toMatchObject({
      sectionId: "pinned",
      title: "Pinned",
      sideChats: [side],
    })
  })

  it("keeps a search selection in order across refresh and pagination without adding it twice", async () => {
    const newer = sessionSummary({
      id: "newer",
      createdAt: "2026-11-04T00:00:00Z",
    })
    const middle = sessionSummary({
      id: "middle",
      createdAt: "2026-11-02T00:00:00Z",
    })
    const older = sessionSummary()
    await boot([newer])
    await useSessionStore.getState().selectSession(older.id, older)
    const ids = () => useSidebarStore.getState().sessionPages[""]?.ids
    expect(ids()).toEqual([newer.id, older.id])
    await useSidebarStore.getState().loadSessions(undefined)
    expect(ids()).toEqual([newer.id, older.id])
    const respond = fakeRef.current.respond
    fakeRef.current.respond = (method, params) =>
      method === "workbench/list"
        ? { sessions: [middle, older] }
        : respond(method, params)
    await useSidebarStore.getState().loadSessions(undefined, { append: true })
    expect(ids()).toEqual([newer.id, middle.id, older.id])
    await useSessionStore.getState().selectSession(newer.id)
    expect(ids()).toEqual([newer.id, middle.id, older.id])
  })

  it("advances the completion watermark without projecting detail status", async () => {
    await boot()
    fakeRef.current.streams[0]?.emitSnapshot({ session })
    fakeRef.current.streams[0]?.emitEvent(
      createEventEnvelope({
        sessionId: session.id,
        seq: 2,
        event: {
          type: EventType.TurnCompleted,
          data: { turnId: "turn_1", outcome: { status: "completed" } },
        },
      }),
    )
    expect(firstRow()).toMatchObject({
      latestCompletionSeq: 2,
      active: true,
      status: "working",
    })
    fakeRef.current.respond = () => sessionSummary({ status: "idle" })
    fakeRef.current.emitSidebarChanged({ sessionId: session.id })
    await vi.waitFor(() => expect(firstRow()?.status).toBe("idle"))
    expect(firstRow()).toHaveProperty("latestCompletionSeq", 2)
  })
})

describe("sidebar session discovery", () => {
  const independent = sessionSummary({
    id: "independent_worker",
    conversationId: "independent_worker",
    parentSessionId: session.id,
    projectId: "project_1",
    title: "Independent worker",
    updatedAt: "2026-11-12T00:00:00.000Z",
    status: "idle",
  })

  it("excludes subagents from independent-session discovery", async () => {
    await boot()
    const hidden = sessionSummary({
      metadata: { agent: { kind: "subagent" } },
      id: "hidden_worker",
      updatedAt: independent.updatedAt,
    })
    fakeRef.current.respond = () => hidden
    fakeRef.current.emitSidebarChanged({ sessionId: hidden.id })
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(useSidebarStore.getState().sessionPages[""]?.ids).toEqual([
      "session_1",
    ])
  })

  it("replaces a session row with its new rollout without creating a duplicate", async () => {
    await boot([sessionSummary()])
    const replacement = sessionSummary({
      rolloutId: "rollout_replacement",
      seq: 0,
      status: "idle",
      updatedAt: independent.updatedAt,
    })
    fakeRef.current.respond = () => replacement
    fakeRef.current.emitSidebarChanged({ sessionId: replacement.id })
    await vi.waitFor(() =>
      expect(firstRow()).toHaveProperty("rolloutId", "rollout_replacement"),
    )

    expect(sidebarLists(useSidebarStore.getState())[""]?.sessions).toEqual([
      replacement,
    ])
    expect(useSidebarStore.getState().sessionPages[""]?.nextCursor).toBe(
      "page_2",
    )
  })

  it("keeps pagination while removing local and remote deletions from late replies", async () => {
    const row = sessionSummary({ projectId: "project_1" })
    const unseen = sessionSummary({ id: "unseen" })
    const kept = sessionSummary({ id: "kept" })
    await boot([row])
    useSidebarStore.setState({
      ...sidebarFixture({
        "": { sessions: [row], nextCursor: "page_2" },
        project_1: { sessions: [row], revealedId: row.id },
      }),
      sidebar: { sections: [], entries: { [row.id]: { title: "Old" } } },
    })
    const page = deferred<{
      sessions: ApiSessionSummary[]
      nextCursor: string
    }>()
    const client = fakeRef.current
    client.requests.length = 0
    client.respond = (method) => {
      if (method === "workbench/list") return page.promise
      throw new ApiRequestError("Unexpected request")
    }
    const appending = useSidebarStore
      .getState()
      .loadSessions(undefined, { append: true })
    const deleting = useSidebarStore
      .getState()
      .runSessionDelete(row.id, async () => {
        client.emitSidebarChanged({ removedSessionId: row.id })
      })
    client.emitSidebarChanged({ removedSessionId: unseen.id })
    expect(await deleting).toBe(true)
    page.resolve({ sessions: [kept, unseen, row], nextCursor: "page_3" })
    expect(await appending).toBe(true)
    const { sessionPages, sessionsById, sidebar } = useSidebarStore.getState()
    expect(sessionPages[""]).toMatchObject({
      ids: [kept.id],
      nextCursor: "page_3",
    })
    expect(sessionPages.project_1).toEqual({ ids: [] })
    expect([...sessionsById.keys()]).toEqual([kept.id])
    expect(sidebar.entries).toEqual({})
    expect(client.requestsFor("sidebar/read")).toHaveLength(0)
    expect(client.requestsFor("workbench/list")).toHaveLength(1)
  })

  it("keeps confirmed archive membership when a summary read predates the mutation", async () => {
    const row = sessionSummary({ projectId: "project_1" })
    await boot([row])
    useSidebarStore.setState(
      sidebarFixture({
        "": { sessions: [row], nextCursor: "all_page_2" },
        project_1: { sessions: [row], nextCursor: "project_page_2" },
        "sidebar:archived": { sessions: [], nextCursor: "archive_page_2" },
      }),
    )
    const staleSummary = deferred<ApiSessionSummary>()
    const update = deferred<SessionSidebar>()
    fakeRef.current.respond = (method) =>
      method === "session/summary" ? staleSummary.promise : update.promise
    fakeRef.current.emitSidebarChanged({ sessionId: session.id })
    const changing = useSidebarStore.getState().changeSidebar({
      type: "session",
      sessionId: session.id,
      archived: true,
    })
    await vi.waitFor(() =>
      expect(fakeRef.current.requestsFor("sidebar/update")).toHaveLength(1),
    )
    const sidebar: SessionSidebar = {
      sections: [],
      entries: { [session.id]: { archived: true } },
    }
    fakeRef.current.emitSidebarChanged({ sessionId: session.id, sidebar })
    update.resolve(sidebar)
    await changing
    staleSummary.resolve(row)
    await new Promise<void>((resolve) => setImmediate(resolve))

    const lists = sidebarLists(useSidebarStore.getState())
    expect(lists[""]?.sessions).toEqual([])
    expect(lists.project_1?.sessions).toEqual([])
    expect(lists["sidebar:archived"]?.sessions).toMatchObject([
      { id: session.id, archived: true },
    ])
    expect(lists.project_1?.nextCursor).toBe("project_page_2")
    expect(lists["sidebar:archived"]?.nextCursor).toBe("archive_page_2")

    fakeRef.current.respond = () => ({
      ...row,
      archived: true,
      status: "waiting",
    })
    fakeRef.current.emitSidebarChanged({ sessionId: session.id })
    await vi.waitFor(() =>
      expect(
        sidebarLists(useSidebarStore.getState())["sidebar:archived"]
          ?.sessions[0]?.status,
      ).toBe("waiting"),
    )
    expect(useSidebarStore.getState().sessionPages.project_1?.ids).toEqual([])
  })
})
