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
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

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
  fireEvent.click(screen.getByRole("button", { name: "Disconnect" }))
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
  fireEvent.click(screen.getByRole("button", { name: "Disconnect" }))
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
  await screen.findByRole("button", { name: "Disconnect" })
  fireEvent.click(screen.getByRole("button", { name: "Disconnect" }))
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

it("opens only the missing permission and verifies it on return before showing Ready", async () => {
  const openPrivacySettings = vi.fn(async () => {})
  vi.stubGlobal("yakitoriDesktop", { computer: { openPrivacySettings } })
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
  const shortcut = await screen.findByRole("button", {
    name: "Open Accessibility",
  })
  expect(screen.queryByRole("button", { name: /Open Screen/ })).toBeNull()
  fireEvent.click(shortcut)
  expect(openPrivacySettings).toHaveBeenCalledWith("accessibility")
  expect(screen.queryByText("Ready")).toBeNull()
  current = {
    ...status,
    permissions: { accessibility: true, screenRecording: true },
  }
  fireEvent.focus(window)
  await screen.findByText("Ready")
  expect(
    screen.queryByRole("button", { name: "Open Accessibility" }),
  ).toBeNull()
  request.mockRejectedValueOnce(new Error("Connection lost"))
  fireEvent.focus(window)
  await screen.findByRole("alert")
  expect(screen.queryByText("Ready")).toBeNull()
  expect(screen.getByRole("button", { name: "Disconnect" })).toBeDefined()
})
