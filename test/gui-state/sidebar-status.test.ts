import "./setup-store-environment.ts"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { inputRecoveryMemory } from "../../src/gui/input-recovery-memory.ts"
import { ApiRequestError } from "../../src/gui/lib/rpc-client.ts"
import {
  useSessionStore,
  useSidebarStore,
} from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { useWorkspaceStore } from "../../src/gui/store/workspace-store.ts"
import { createEventEnvelope, EventType } from "../../src/kernel/events.ts"
import type {
  ApiSessionDetail,
  ApiSessionSummary,
} from "../../src/protocol/application.ts"
import type { SessionSidebar } from "../../src/protocol/sidebar.ts"
import { FakeRpcClient } from "../gui/fake-rpc-client.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"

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
  return useSidebarStore.getState().sessionsByProject[""]?.sessions[0]
}

function completeItem() {
  fakeRef.current.streams[0]?.emitEvent(
    createEventEnvelope({
      sessionId: session.id,
      seq: 2,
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

  it("advances updatedAt and title and reorders loaded lists when a background native session updates", async () => {
    const older = sessionSummary({
      id: "older_session",
      title: "Original title",
      updatedAt: "2026-11-01T00:00:00.000Z",
      status: "idle",
      active: false,
    })
    const newer = sessionSummary({
      id: "newer_session",
      title: "Newer session",
      updatedAt: "2026-11-02T00:00:00.000Z",
      status: "idle",
      active: false,
    })
    await boot([newer, older])
    fakeRef.current.respond = (method) => {
      if (method === "session/summary")
        return sessionSummary({
          ...older,
          seq: 5,
          title: "Updated title",
          updatedAt: "2026-11-03T00:00:00.000Z",
          active: true,
          status: "working",
        })
      throw new ApiRequestError("not found", "not_found")
    }
    fakeRef.current.emitSidebarChanged({ sessionId: older.id })
    await vi.waitFor(() => expect(firstRow()?.id).toBe("older_session"))
    expect(firstRow()).toMatchObject({
      id: "older_session",
      title: "Updated title",
      updatedAt: "2026-11-03T00:00:00.000Z",
      active: true,
      status: "working",
    })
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

    expect(
      useSidebarStore
        .getState()
        .sessionsByProject[""]?.sessions.map((row) => row.id),
    ).toEqual(["session_1"])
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

    expect(useSidebarStore.getState().sessionsByProject[""]?.sessions).toEqual([
      replacement,
    ])
    expect(useSidebarStore.getState().sessionsByProject[""]?.nextCursor).toBe(
      "page_2",
    )
  })

  it("keeps confirmed archive membership when a summary read predates the mutation", async () => {
    const row = sessionSummary({ projectId: "project_1" })
    await boot([row])
    useSidebarStore.setState({
      sessionsByProject: {
        "": { sessions: [row], nextCursor: "all_page_2" },
        project_1: { sessions: [row], nextCursor: "project_page_2" },
        "sidebar:archived": { sessions: [], nextCursor: "archive_page_2" },
      },
    })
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

    const lists = useSidebarStore.getState().sessionsByProject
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
        useSidebarStore.getState().sessionsByProject["sidebar:archived"]
          ?.sessions[0]?.status,
      ).toBe("waiting"),
    )
    expect(
      useSidebarStore.getState().sessionsByProject.project_1?.sessions,
    ).toEqual([])
  })
})
