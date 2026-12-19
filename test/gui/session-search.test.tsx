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
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import { createInitialSessionState } from "../../src/gui/store/session-state.ts"

const { request } = vi.hoisted(() => ({ request: vi.fn() }))
vi.mock("../../src/gui/lib/rpc-client.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/gui/lib/rpc-client.ts")>()),
  getAppRpcClient: () => ({ request }),
}))

beforeEach(() => {
  request.mockReset()
  useSessionStore.setState(createInitialSessionState())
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

it("does not append an old page after the archive filter changes", async () => {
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
    (_method: string, params: { archived: boolean; cursor?: string }) => {
      if (params.cursor)
        return new Promise((resolve) => {
          finishPage = resolve
        })
      return Promise.resolve(
        params.archived
          ? { data: [summary("Archived")] }
          : { data: [summary("Current")], nextCursor: "next" },
      )
    },
  )
  render(<SessionSearch onClose={() => {}} />)
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "term" } })
  fireEvent.click(
    await screen.findByRole("button", { name: "Show more results" }),
  )
  expect(finishPage).toBeDefined()
  fireEvent.click(
    screen.getByRole("checkbox", { name: "Include archived sessions" }),
  )
  await screen.findByRole("button", { name: /Archived/ })
  await act(async () => finishPage?.({ data: [summary("Old page")] }))
  expect(screen.queryByRole("button", { name: /Current|Old page/ })).toBeNull()
  expect(screen.getByRole("button", { name: /Archived/ })).toBeDefined()
})
