// @vitest-environment happy-dom
import { act, cleanup, render, screen } from "@testing-library/react"
import { userEvent } from "@testing-library/user-event"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { SessionItems } from "../../src/gui/components/sidebar-sessions.tsx"
import { useSidebarStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { setTestRendererState } from "../support/renderer-state-fixture.ts"
import { FakeRpcClient } from "./fake-rpc-client.ts"

const fakeRef = vi.hoisted(() => ({
  current: undefined as unknown as FakeRpcClient,
}))
vi.mock("../../src/gui/lib/rpc-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/gui/lib/rpc-client.ts")>()),
  getAppRpcClient: () => fakeRef.current,
}))

beforeEach(() => {
  fakeRef.current = new FakeRpcClient()
  window.localStorage.clear()
  setTestRendererState({
    ...createInitialSessionState(),
    sidebar: {
      sections: [
        { id: "work", name: "Work" },
        { id: "old", name: "Deleted section" },
      ],
      entries: {},
    },
    sessionsByProject: {
      project_1: {
        sessions: [
          {
            id: "session_1",
            rolloutId: "rollout_1",
            conversationId: "session_1",
            seq: 1,
            title: "My conversation",
            createdAt: "2026-10-08T00:00:00Z",
            updatedAt: "2026-10-08T00:00:00Z",
          },
        ],
      },
    },
  })
})
afterEach(cleanup)

it("uses the latest section choices while a conversation submenu stays open", async () => {
  const changeSidebar = vi.fn().mockResolvedValue(true)
  useSidebarStore.setState({ changeSidebar })
  const user = userEvent.setup()
  render(<SessionItems projectId="project_1" />)
  await user.pointer({
    target: screen.getByRole("button", { name: "My conversation" }),
    keys: "[MouseRight]",
  })
  screen.getByRole("menuitem", { name: "Move to section" }).focus()
  await user.keyboard("{ArrowRight}")
  expect(
    screen.getByRole("menuitemradio", { name: "Deleted section" }),
  ).toBeDefined()

  fakeRef.current.sidebarResponse = {
    sections: [
      { id: "work", name: "Renamed work" },
      { id: "new", name: "New section" },
    ],
    entries: {},
  }
  await act(async () => useSidebarStore.getState().loadSidebar())

  expect(
    screen.queryByRole("menuitemradio", { name: "Deleted section" }),
  ).toBeNull()
  expect(screen.queryByRole("menuitemradio", { name: "Work" })).toBeNull()
  expect(
    screen.getByRole("menuitemradio", { name: "Renamed work" }),
  ).toBeDefined()
  await user.click(screen.getByRole("menuitemradio", { name: "New section" }))
  expect(changeSidebar).toHaveBeenCalledExactlyOnceWith({
    type: "session",
    sessionId: "session_1",
    sectionId: "new",
  })
})
