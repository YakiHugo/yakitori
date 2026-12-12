import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { ComputerPanel } from "../../src/gui/components/computer-panel.tsx"
import type { ComputerUseStatus } from "../../src/protocol/connections.ts"

const { request, listeners } = vi.hoisted(() => ({
  request: vi.fn(),
  listeners: new Set<(status: ComputerUseStatus) => void>(),
}))
vi.mock("../../src/gui/lib/rpc-client.ts", () => ({
  getAppRpcClient: () => ({
    request,
    subscribeToComputerStatusChanges(
      listener: (status: ComputerUseStatus) => void,
    ) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }),
}))
afterEach(cleanup)

const disconnected: ComputerUseStatus = {
  available: true,
  connected: false,
  backend: "yakitori-native",
  serverName: "computer",
  tools: [],
}

it("can stop input before the initial probe returns and ignores a late connected result", async () => {
  const probe = Promise.withResolvers<ComputerUseStatus>()
  request.mockImplementation(async (method: string) =>
    method === "computer/takeover" ? disconnected : probe.promise,
  )
  render(<ComputerPanel apiBase="http://localhost:4100" />)
  fireEvent.click(screen.getByRole("button", { name: "Take over computer" }))
  await screen.findByRole("button", { name: "Connect computer" })
  await act(async () => {
    probe.resolve({ ...disconnected, connected: true })
  })
  expect(screen.queryByRole("button", { name: "Disconnect" })).toBeNull()
  expect(
    screen
      .getByRole("button", { name: "Connect computer" })
      .hasAttribute("disabled"),
  ).toBe(false)
})

it("a slow refresh cannot interrupt takeover or expose reconnection while input is draining", async () => {
  const probe = Promise.withResolvers<ComputerUseStatus>()
  const release = Promise.withResolvers<ComputerUseStatus>()
  request
    .mockResolvedValueOnce({ ...disconnected, connected: true })
    .mockImplementation(async (method: string) =>
      method === "computer/takeover" ? release.promise : probe.promise,
    )
  const panel = render(<ComputerPanel apiBase="http://localhost:4100" />)
  await screen.findByRole("button", { name: "Disconnect" })
  fireEvent.click(
    screen.getByRole("button", { name: "Refresh computer connection" }),
  )
  fireEvent.click(screen.getByRole("button", { name: "Take over computer" }))
  panel.rerender(
    <ComputerPanel apiBase="http://localhost:4100" active={false} />,
  )
  panel.rerender(<ComputerPanel apiBase="http://localhost:4100" />)
  await act(async () => {
    for (const listener of listeners) listener(disconnected)
    probe.reject(new Error("Superseded probe failed"))
  })
  expect(screen.queryByRole("alert")).toBeNull()
  expect(screen.queryByRole("button", { name: "Connect computer" })).toBeNull()
  expect(
    screen
      .getByRole("button", { name: "Waiting for input release…" })
      .hasAttribute("disabled"),
  ).toBe(true)
  await act(async () => {
    release.resolve(disconnected)
  })
  await screen.findByRole("button", { name: "Connect computer" })
})

it("a pushed takeover supersedes an outstanding connection probe", async () => {
  const probe = Promise.withResolvers<ComputerUseStatus>()
  request.mockReturnValue(probe.promise)
  render(<ComputerPanel apiBase="http://localhost:4100" />)
  await act(async () => {
    for (const listener of listeners)
      listener({ ...disconnected, takenOver: true })
    probe.resolve({ ...disconnected, connected: true })
  })
  expect(
    screen
      .getByRole("button", { name: "Connect computer" })
      .hasAttribute("disabled"),
  ).toBe(false)
})

it.each([
  true,
  false,
])("waits for computer takeover settlement before offering reconnection (connected=%s)", async (connected) => {
  const stopped = Promise.withResolvers<ComputerUseStatus>()
  const status: ComputerUseStatus = {
    available: true,
    connected,
    inputOwner: { sessionId: "owner", turnId: "turn_owner" },
    backend: "yakitori-native",
    serverName: "computer",
    tools: ["observe", "input", "app"],
  }
  request.mockImplementation(async (method: string) =>
    method === "computer/takeover" ? stopped.promise : status,
  )
  render(<ComputerPanel apiBase="http://localhost:4100" />)
  await screen.findByRole("button", {
    name: connected ? "Disconnect" : "Connect computer",
  })
  fireEvent.click(screen.getByRole("button", { name: "Take over computer" }))
  expect(screen.queryByRole("button", { name: "Connect computer" })).toBeNull()
  expect(
    screen
      .getByRole("button", { name: "Waiting for input release…" })
      .hasAttribute("disabled"),
  ).toBe(true)
  await act(async () => {
    stopped.resolve({
      available: true,
      backend: "yakitori-native",
      serverName: "computer",
      tools: [],
      connected: false,
    })
  })
  expect(
    screen
      .getByRole("button", { name: "Connect computer" })
      .hasAttribute("disabled"),
  ).toBe(false)
})

it("requires OS access before presenting a connected computer as ready, and refreshes after access changes", async () => {
  const status: ComputerUseStatus = {
    available: true,
    connected: true,
    backend: "yakitori-native",
    serverName: "computer",
    tools: ["observe", "input", "app"],
    permissions: { accessibility: false, screenRecording: true },
  }
  let current = status
  request.mockImplementation(async (method: string) =>
    method === "computer/preview/catalog"
      ? { targets: [] }
      : method === "computer/preview/stop"
        ? {}
        : current,
  )
  render(<ComputerPanel apiBase="http://localhost:4100" />)
  await screen.findByText("Connected · macOS access required")
  expect(screen.queryByText("Ready for your next message")).toBeNull()
  expect(screen.queryByText(/Describe the app and task/)).toBeNull()
  current = {
    ...status,
    permissions: { accessibility: true, screenRecording: true },
  }
  fireEvent.click(
    screen.getByRole("button", { name: "Refresh computer connection" }),
  )
  await screen.findByText("Ready for your next message")
  expect(screen.queryByText("Connected · macOS access required")).toBeNull()
  expect(screen.queryByText(/If macOS requests access/)).toBeNull()
  expect(screen.getByText(/Describe the app and task/)).toBeDefined()
})

it("reflects connection changes pushed by the server without another permission probe", async () => {
  request.mockClear()
  const status: ComputerUseStatus = {
    available: true,
    connected: true,
    backend: "yakitori-native",
    serverName: "computer",
    tools: ["observe", "input", "app"],
    permissions: { accessibility: true, screenRecording: true },
  }
  request.mockImplementation(async (method) =>
    method === "computer/preview/catalog"
      ? { targets: [] }
      : method === "computer/preview/stop"
        ? {}
        : { ...status, connected: false, tools: [] },
  )
  render(<ComputerPanel apiBase="http://localhost:4100" />)
  await screen.findByRole("button", { name: "Connect computer" })
  await act(async () => {
    for (const listener of listeners) listener(status)
  })
  await screen.findByText("Ready for your next message")
  expect(
    request.mock.calls.filter(([method]) => method === "computer/status"),
  ).toHaveLength(1)
})
