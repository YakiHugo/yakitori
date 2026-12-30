// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { SessionSearch } from "../../src/gui/components/session-search.tsx"
import { SidebarFrame } from "../../src/gui/components/sidebar-frame.tsx"
import { TooltipProvider } from "../../src/gui/components/ui/tooltip.tsx"
import {
  useSessionStore,
  useSidebarStore,
  useUiOverlayStore,
} from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"
import { sidebarFixture } from "../support/renderer-state-fixture.ts"

const { request } = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock("../../src/gui/lib/rpc-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/gui/lib/rpc-client.ts")>()),
  getAppRpcClient: () => ({ request }),
}))

beforeEach(() => {
  request.mockReset()
  useSessionStore.setState(createInitialSessionState())
  useSidebarStore.setState(sidebarFixture({}))
  useUiOverlayStore.setState({ settingsSection: undefined })
})
afterEach(cleanup)

it("discards old search successes and failures after a newer query is displayed", async () => {
  let resolveOld: ((value: { data: [] }) => void) | undefined
  let rejectOld: ((cause: Error) => void) | undefined
  request.mockImplementation(
    (_method: string, params: { searchTerm: string }) => {
      if (params.searchTerm === "old-success")
        return new Promise((resolve) => {
          resolveOld = resolve
        })
      if (params.searchTerm === "old-error")
        return new Promise((_resolve, reject) => {
          rejectOld = reject
        })
      return Promise.resolve({ data: [] })
    },
  )
  render(<SessionSearch onClose={() => {}} />)
  const input = screen.getByRole("textbox", { name: "Search sessions" })
  fireEvent.change(input, { target: { value: "old-success" } })
  await waitFor(() => expect(resolveOld).toBeDefined())
  fireEvent.change(input, { target: { value: "old-error" } })
  await waitFor(() => expect(rejectOld).toBeDefined())
  fireEvent.change(input, { target: { value: "new" } })
  await screen.findByText("No matching sessions")
  await act(async () => {
    resolveOld?.({ data: [] })
    rejectOld?.(new Error("Outdated failure"))
  })
  expect(screen.getByText("No matching sessions")).toBeDefined()
  expect(screen.queryByText("Outdated failure")).toBeNull()
  expect(screen.queryByRole("button", { name: "Retry search" })).toBeNull()
})

it("does not append an old page after the query changes", async () => {
  const summary = (id: string) => ({
    session: {
      id,
      conversationId: id,
      seq: 1,
      title: id,
      createdAt: "2026-09-20T00:00:00Z",
      updatedAt: "2026-09-20T00:00:00Z",
    },
    snippet: id,
  })
  let finishPage: ((value: unknown) => void) | undefined
  request.mockImplementation(
    (_method: string, params: { searchTerm: string; cursor?: string }) => {
      if (params.cursor)
        return new Promise((resolve) => {
          finishPage = resolve
        })
      return Promise.resolve(
        params.searchTerm === "second"
          ? { data: [summary("Second")] }
          : { data: [summary("First")], nextCursor: "next" },
      )
    },
  )
  render(<SessionSearch onClose={() => {}} />)
  const input = screen.getByRole("textbox", { name: "Search sessions" })
  fireEvent.change(input, { target: { value: "first" } })
  fireEvent.click(
    await screen.findByRole("button", { name: "Show more results" }),
  )
  expect(finishPage).toBeDefined()
  fireEvent.change(input, { target: { value: "second" } })
  await screen.findByRole("button", { name: /Second/ })
  await act(async () => finishPage?.({ data: [summary("Old page")] }))
  expect(screen.queryByRole("button", { name: /First|Old page/ })).toBeNull()
  expect(screen.getByRole("button", { name: /Second/ })).toBeDefined()
})

it("lists recent active sessions when empty and searches active and archived together without a checkbox", async () => {
  useSidebarStore.setState(
    sidebarFixture({
      "": {
        sessions: [
          {
            id: "session_recent",
            rolloutId: "rollout_recent",
            conversationId: "session_recent",
            seq: 1,
            title: "Recent active chat",
            createdAt: "2026-09-20T00:00:00Z",
            updatedAt: "2026-09-21T00:00:00Z",
            sidebarAt: "2026-09-21T00:00:00Z",
          },
          {
            id: "session_archived",
            rolloutId: "rollout_archived",
            conversationId: "session_archived",
            seq: 1,
            title: "Old archived chat",
            archived: true,
            createdAt: "2026-09-10T00:00:00Z",
            updatedAt: "2026-09-10T00:00:00Z",
            sidebarAt: "2026-09-10T00:00:00Z",
          },
        ],
      },
    }),
  )
  request.mockResolvedValue({
    data: [
      {
        session: {
          id: "session_archived",
          rolloutId: "rollout_archived",
          conversationId: "session_archived",
          seq: 1,
          title: "Old archived chat",
          archived: true,
          createdAt: "2026-09-10T00:00:00Z",
          updatedAt: "2026-09-10T00:00:00Z",
        },
        snippet: "Old archived chat",
      },
    ],
  })
  render(<SessionSearch onClose={() => {}} />)
  expect(screen.queryByRole("checkbox")).toBeNull()
  expect(screen.getByText("Recent sessions")).toBeDefined()
  expect(
    screen.getByRole("button", { name: /Recent active chat/ }),
  ).toBeDefined()
  expect(screen.queryByRole("button", { name: /Old archived chat/ })).toBeNull()

  fireEvent.change(screen.getByRole("textbox", { name: "Search sessions" }), {
    target: { value: "archived" },
  })
  const archivedRow = await screen.findByRole("button", {
    name: /Old archived chat/,
  })
  expect(archivedRow.textContent).toContain("Archived")
  expect(request).toHaveBeenCalledWith("workbench/search", {
    searchTerm: "archived",
  })

  // Switching to Chats reuses the active search without refetching; Tools queries toolActivity.
  fireEvent.click(screen.getByRole("tab", { name: "Chats" }))
  expect(request).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole("tab", { name: "Tools" }))
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith("workbench/search", {
      searchTerm: "archived",
      toolActivity: true,
    }),
  )
})

it("toggles SessionSearch with Cmd/Ctrl+K even when the sidebar is collapsed unless another modal is open", async () => {
  render(
    <TooltipProvider>
      <SidebarFrame open={false} setOpen={() => {}} />
    </TooltipProvider>,
  )
  expect(screen.queryByRole("dialog", { name: "Search sessions" })).toBeNull()

  fireEvent.keyDown(window, { key: "k", code: "KeyK", metaKey: true })
  expect(screen.getByRole("dialog", { name: "Search sessions" })).toBeDefined()

  fireEvent.keyDown(window, { key: "k", code: "KeyK", metaKey: true })
  expect(screen.queryByRole("dialog", { name: "Search sessions" })).toBeNull()

  const otherDialog = document.createElement("dialog")
  otherDialog.setAttribute("open", "")
  document.body.append(otherDialog)
  try {
    fireEvent.keyDown(window, { key: "k", code: "KeyK", metaKey: true })
    expect(screen.queryByRole("dialog", { name: "Search sessions" })).toBeNull()
  } finally {
    otherDialog.remove()
  }
})
