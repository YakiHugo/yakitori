import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { EngineHistory } from "../../src/gui/components/engine-history.tsx"
import {
  initialEngineState,
  useEngineStore,
} from "../../src/gui/store/engine-store.ts"
import type {
  EngineDescriptor,
  EngineHistorySession,
} from "../../src/protocol/engine.ts"

const { request, select } = vi.hoisted(() => ({
  request: vi.fn(),
  select: vi.fn(),
}))
vi.mock("../../src/gui/lib/rpc-client.ts", async (original) => ({
  ...(await original<object>()),
  getAppRpcClient: () => ({ request }),
}))
vi.mock("../../src/gui/store/engine-store.ts", async (original) => ({
  ...(await original<object>()),
  selectEngineSession: select,
}))
const fixture: EngineDescriptor = {
  id: "fixture",
  kind: "acp",
  label: "Fixture",
  available: true,
  capabilities: {
    resume: false,
    load: false,
    list: false,
    queue: false,
    steer: false,
    subagents: false,
    fork: false,
  },
}
const first: EngineHistorySession = {
  historyId: "one",
  title: "First conversation",
  cwd: "/original",
}
const second: EngineHistorySession = {
  historyId: "two",
  title: "Second conversation",
  cwd: "/other",
}
beforeEach(() => {
  request.mockReset()
  select.mockReset()
  useEngineStore.setState({ ...initialEngineState, engines: [fixture] }, true)
})
afterEach(cleanup)
function browse(engineId = "fixture", label = "Fixture") {
  render(<EngineHistory engineId={engineId} />)
  fireEvent.click(
    screen.getByRole("button", { name: `Session history for ${label}` }),
  )
}
it("retains earlier rows and retries the same opaque cursor after a page fails", async () => {
  const cursor = "more/+=="
  request
    .mockResolvedValueOnce({
      historyAccess: "load",
      sessions: [first],
      nextCursor: cursor,
    })
    .mockRejectedValueOnce(new Error("Catalog interrupted"))
    .mockResolvedValueOnce({
      historyAccess: "load",
      sessions: [{ ...first, title: "Renamed first" }, second],
    })
  browse()
  fireEvent.click(
    await screen.findByRole("button", { name: "Load more conversations" }),
  )
  await screen.findByText("Catalog interrupted")
  expect(
    screen.getByRole("button", { name: "First conversation" }),
  ).toBeDefined()
  fireEvent.click(screen.getByRole("button", { name: "Retry" }))
  await screen.findByRole("button", { name: "Second conversation" })
  expect(
    screen.queryByRole("button", { name: "First conversation" }),
  ).toBeNull()
  expect(screen.getAllByRole("listitem")).toHaveLength(2)
  expect(
    request.mock.calls
      .filter(([method]) => method === "engineHistory/list")
      .map(([, params]) => params),
  ).toEqual([
    { engineId: "fixture" },
    { engineId: "fixture", cursor },
    { engineId: "fixture", cursor },
  ])
})
it("ignores a late catalog response when the engine is disabled", async () => {
  const late = Promise.withResolvers<unknown>()
  request.mockImplementation(async () => late.promise)
  browse()
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith("engineHistory/list", {
      engineId: "fixture",
    }),
  )
  act(() =>
    useEngineStore.setState({
      engines: [{ ...fixture, available: false }],
    }),
  )
  expect(screen.getByRole("status").textContent).toBe(
    "This engine is unavailable.",
  )
  await act(async () =>
    late.resolve({ historyAccess: "load", sessions: [first] }),
  )
  expect(
    screen.queryByRole("button", { name: "First conversation" }),
  ).toBeNull()
})

it("can advance past an overlapping page and stops at a repeated cursor", async () => {
  request
    .mockResolvedValueOnce({
      historyAccess: "load",
      sessions: [first, first],
      nextCursor: "a",
    })
    .mockResolvedValueOnce({
      historyAccess: "load",
      sessions: [first],
      nextCursor: "b",
    })
    .mockResolvedValueOnce({
      historyAccess: "load",
      sessions: [second],
      nextCursor: "a",
    })
    .mockResolvedValueOnce({ historyAccess: "load", sessions: [second] })
  browse()
  const more = () =>
    screen.findByRole("button", { name: "Load more conversations" })
  fireEvent.click(await more())
  fireEvent.click(await more())
  expect((await screen.findByRole("alert")).textContent).toBe(
    "The engine repeated a history page.",
  )
  expect(screen.getAllByRole("listitem")).toHaveLength(2)
  expect(
    screen.queryByRole("button", { name: "Load more conversations" }),
  ).toBeNull()
  fireEvent.click(screen.getByRole("button", { name: "Refresh history" }))
  await screen.findByRole("button", { name: "Second conversation" })
  expect(screen.getAllByRole("listitem")).toHaveLength(1)
})
