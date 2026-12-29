// @vitest-environment happy-dom
import { act, cleanup, render, screen, within } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { SessionItems } from "../../src/gui/components/sidebar-sessions.tsx"
import { ApiRequestError } from "../../src/gui/lib/rpc-client.ts"
import {
  initialEngineState,
  useEngineStore,
} from "../../src/gui/store/engine-store.ts"
import { useNoticeStore } from "../../src/gui/store/notice-store.ts"
import {
  useSessionStore,
  useSidebarStore,
} from "../../src/gui/store/renderer-stores.ts"
import type {
  WorkbenchExternalSession,
  WorkbenchSession,
} from "../../src/protocol/workbench.ts"
import {
  setTestRendererState,
  sidebarFixture,
} from "../support/renderer-state-fixture.ts"
import { FakeRpcClient } from "./fake-rpc-client.ts"

const fakeRef = vi.hoisted(() => ({
  current: undefined as unknown as FakeRpcClient,
}))
vi.mock("../../src/gui/lib/rpc-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/gui/lib/rpc-client.ts")>()),
  getAppRpcClient: () => fakeRef.current,
}))

const conversation = {
  id: "session_1",
  projectId: "project_1",
  engineId: "acp",
  workingDirectory: "/workspace",
  createdAt: "2026-10-08T00:00:00Z",
  updatedAt: "2026-10-08T00:00:00Z",
  title: "Engine conversation",
} satisfies WorkbenchExternalSession

const nativeConversation = {
  id: "session_native_1",
  projectId: "project_1",
  conversationId: "session_native_1",
  rolloutId: "session_native_1",
  active: false,
  status: "idle",
  seq: 1,
  workingDirectory: "/workspace",
  createdAt: "2026-10-08T00:00:00Z",
  updatedAt: "2026-10-08T00:00:00Z",
  title: "Native conversation",
} satisfies WorkbenchSession

beforeEach(() => {
  fakeRef.current = new FakeRpcClient()
  useEngineStore.setState(initialEngineState, true)
  useNoticeStore.getState().reset()
  setTestRendererState(
    sidebarFixture({
      "": { sessions: [conversation] },
      project_1: { sessions: [conversation] },
    }),
    true,
  )
})
afterEach(cleanup)

it.each([
  "fails",
  "succeeds",
] as const)("hides a deleting engine conversation across list refreshes and settles when deletion %s", async (result) => {
  const deletion = Promise.withResolvers<{ deleted: boolean }>()
  let sessions = [conversation]
  fakeRef.current.respond = (method) => {
    if (method === "engineSession/delete") return deletion.promise
    if (method === "workbench/list") return { sessions }
    throw new Error(`Unexpected request: ${method}`)
  }
  const user = userEvent.setup()
  render(
    <>
      <section aria-label="All conversations">
        <SessionItems />
      </section>
      <section aria-label="Project conversations">
        <SessionItems projectId="project_1" />
      </section>
    </>,
  )

  const all = within(screen.getByRole("region", { name: "All conversations" }))
  await user.pointer({
    target: all.getByRole("button", { name: "Engine conversation" }),
    keys: "[MouseRight]",
  })
  await user.click(
    screen.getByRole("menuitem", { name: "Delete conversation" }),
  )
  await user.click(screen.getByRole("button", { name: "Confirm" }))

  const rows = () =>
    screen.queryAllByRole("button", { name: conversation.title })
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(rows()).toHaveLength(0)
  await act(async () => {
    await useSidebarStore.getState().loadSessions("project_1")
  })
  expect(rows()).toHaveLength(0)

  await act(async () => {
    if (result === "fails")
      deletion.reject(new ApiRequestError("Engine did not stop", "conflict"))
    else {
      sessions = []
      deletion.resolve({ deleted: true })
    }
  })
  if (result === "fails") {
    expect(rows()).toHaveLength(2)
    expect(useSessionStore.getState().message).toBeUndefined()
    expect(useNoticeStore.getState().notices).toMatchObject([
      { message: "Engine did not stop", tone: "error" },
    ])
  } else {
    expect(rows()).toHaveLength(0)
  }
  expect(useSidebarStore.getState().deletingSessionIds.size).toBe(0)
})

it.each([
  "fails",
  "succeeds",
] as const)("hides a deleting native conversation immediately without locking the dialog and settles when deletion %s", async (result) => {
  setTestRendererState(
    sidebarFixture({
      "": { sessions: [nativeConversation] },
      project_1: { sessions: [nativeConversation] },
    }),
    true,
  )
  const deletion = Promise.withResolvers<{ sessionId: string }>()
  let sessions = [nativeConversation]
  fakeRef.current.respond = (method) => {
    if (method === "session/delete") return deletion.promise
    if (method === "sidebar/read") return { sections: [], entries: {} }
    if (method === "workbench/list") return { sessions }
    throw new Error(`Unexpected request: ${method}`)
  }
  const user = userEvent.setup()
  render(
    <>
      <section aria-label="All conversations">
        <SessionItems />
      </section>
      <section aria-label="Project conversations">
        <SessionItems projectId="project_1" />
      </section>
    </>,
  )

  const all = within(screen.getByRole("region", { name: "All conversations" }))
  await user.pointer({
    target: all.getByRole("button", { name: "Native conversation" }),
    keys: "[MouseRight]",
  })
  await user.click(
    screen.getByRole("menuitem", { name: "Delete conversation" }),
  )
  await user.click(screen.getByRole("button", { name: "Confirm" }))

  const rows = () =>
    screen.queryAllByRole("button", { name: nativeConversation.title })
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(rows()).toHaveLength(0)
  await act(async () => {
    await useSidebarStore.getState().loadSessions("project_1")
  })
  expect(rows()).toHaveLength(0)

  await act(async () => {
    if (result === "fails")
      deletion.reject(new ApiRequestError("Session did not stop", "conflict"))
    else {
      sessions = []
      deletion.resolve({ sessionId: nativeConversation.id })
    }
  })
  if (result === "fails") {
    expect(rows()).toHaveLength(2)
    expect(useSessionStore.getState().message).toBeUndefined()
    expect(useNoticeStore.getState().notices).toMatchObject([
      { message: "Session did not stop", tone: "error" },
    ])
  } else {
    expect(rows()).toHaveLength(0)
  }
  expect(useSidebarStore.getState().deletingSessionIds.size).toBe(0)
  expect(useSessionStore.getState().inFlightActions.size).toBe(0)
})
