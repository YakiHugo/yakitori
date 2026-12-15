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
it("keeps the access advertised for each conversation across history pages", async () => {
  request
    .mockResolvedValueOnce({
      historyAccess: "resume",
      sessions: [first],
      nextCursor: "next",
    })
    .mockResolvedValueOnce({
      historyAccess: "list",
      sessions: [second],
      nextCursor: "last",
    })
    .mockResolvedValueOnce({
      historyAccess: "load",
      sessions: [{ ...first, historyId: "three", title: "Third conversation" }],
    })
  browse()
  const loadMore = () =>
    screen.findByRole("button", { name: "Load more conversations" })
  fireEvent.click(await loadMore())
  await screen.findByRole("button", { name: "Second conversation" })
  const resumable = screen.getByRole<HTMLButtonElement>("button", {
    name: "First conversation",
  })
  expect(resumable.disabled).toBe(false)
  expect(resumable.getAttribute("aria-description")).toContain(
    "Earlier messages appear if the engine sends them.",
  )
  fireEvent.click(await loadMore())
  await screen.findByRole("button", { name: "Third conversation" })
  const browseOnly = screen.getByRole<HTMLButtonElement>("button", {
    name: "Second conversation",
  })
  expect(browseOnly.disabled).toBe(true)
  expect(browseOnly.getAttribute("aria-description")).toContain("Browse only")
  expect(
    screen.queryByText("This engine supports browsing history only."),
  ).toBeNull()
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
it("hides session history when the probed catalog reports no list support or the engine is disabled", () => {
  useEngineStore.setState({
    engines: [
      {
        ...fixture,
        catalog: {
          status: "ready",
          updatedAt: 1,
          capabilities: { ...fixture.capabilities, list: false },
          controls: [],
          modelOptions: {},
          commands: [],
        },
      },
    ],
  })
  const { rerender } = render(<EngineHistory engineId="fixture" />)
  expect(
    screen.queryByRole("button", { name: "Session history for Fixture" }),
  ).toBeNull()

  act(() =>
    useEngineStore.setState({
      engines: [
        {
          ...fixture,
          catalog: {
            status: "ready",
            updatedAt: 2,
            capabilities: { ...fixture.capabilities, list: true },
            controls: [],
            modelOptions: {},
            commands: [],
          },
        },
      ],
    }),
  )
  rerender(<EngineHistory engineId="fixture" />)
  expect(
    screen.getByRole("button", { name: "Session history for Fixture" }),
  ).toBeDefined()

  act(() =>
    useEngineStore.setState({
      engines: [{ ...fixture, available: false }],
    }),
  )
  rerender(<EngineHistory engineId="fixture" />)
  expect(
    screen.queryByRole("button", { name: "Session history for Fixture" }),
  ).toBeNull()
})
it("opens a local conversation on a list-only engine and ignores completion after dismissing the dialog", async () => {
  const open = Promise.withResolvers<unknown>()
  request.mockImplementation(async (method) =>
    method === "engineHistory/open"
      ? open.promise
      : {
          historyAccess: "list",
          sessions: [first, { ...second, localSessionId: "local_two" }],
        },
  )
  browse()
  const local = await screen.findByRole("button", {
    name: "Second conversation",
  })
  expect(
    (
      screen.getByRole("button", {
        name: "First conversation",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true)
  fireEvent.click(local)
  fireEvent.click(local)
  fireEvent.click(screen.getByRole("button", { name: "Close" }))
  await act(async () => open.resolve({ id: "local_two", engineId: "fixture" }))
  expect(
    request.mock.calls.filter(([method]) => method === "engineHistory/open"),
  ).toEqual([["engineHistory/open", { engineId: "fixture", historyId: "two" }]])
  expect(select).not.toHaveBeenCalled()
  expect(screen.queryByRole("dialog")).toBeNull()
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
