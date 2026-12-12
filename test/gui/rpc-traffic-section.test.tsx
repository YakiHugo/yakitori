// @vitest-environment happy-dom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { RpcTrafficSection } from "../../src/gui/components/rpc-traffic-section.tsx"
import { useSessionStore } from "../../src/gui/store/renderer-stores.ts"
import type { ApiServerDiagnostics } from "../../src/protocol/application.ts"

const request = vi.hoisted(() => vi.fn<() => Promise<ApiServerDiagnostics>>())
vi.mock("../../src/gui/lib/rpc-client.ts", () => ({
  getAppRpcClient: () => ({ request }),
}))

function snapshot(): ApiServerDiagnostics {
  const call = {
    requests: 1,
    responses: 1,
    errors: 0,
    overloaded: 0,
    discarded: 0,
    requestBytes: 250,
    responseBytes: 500,
    meanMs: 4,
    p95Ms: 4,
    maxMs: 4,
    meanWaitMs: 1,
    maxWaitMs: 1,
  }
  return {
    process: {
      id: 12,
      uptimeSeconds: 65,
      heapUsedBytes: 1200,
      residentMemoryBytes: 2000,
    },
    gauges: { rpc_inflight_requests: 1, rpc_inflight_limit: 128 },
    rpc: {
      startedAt: 0,
      sampledAt: 64_500,
      bucketMs: 5000,
      p95Ms: 43,
      methods: {
        "session/open": { ...call, responseBytes: 10500 },
        "session/create": {
          ...call,
          meanMs: 43,
          p95Ms: 43,
          maxMs: 43,
          maxWaitMs: 21,
          meanWaitMs: 21,
        },
      },
      received: { messages: 2, bytes: 500 },
      sent: { messages: 2, bytes: 11000 },
      pushes: {},
      history: Array.from({ length: 13 }, (_, i) => ({
        startedAt: i * 5000,
        requests: i === 0 || i === 12 ? 1 : 0,
        receivedBytes: i === 0 || i === 12 ? 250 : 0,
        sentBytes: i === 0 ? 10500 : i === 12 ? 500 : 0,
        errors: 0,
      })),
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  request.mockReset().mockResolvedValue(snapshot())
  useSessionStore.setState({ apiBase: "http://127.0.0.1:4142" })
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})
const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
const click = (name: string) =>
  fireEvent.click(screen.getByRole("button", { name }))

it("inspects intervals and latency locally while totals stay cumulative", async () => {
  render(<RpcTrafficSection />)
  await advance(0)
  expect(screen.getByText("Peak 10.8 KB")).toBeDefined()
  click("1 min")
  expect(screen.getByText("Peak 750 B")).toBeDefined()
  const slider = screen.getByRole("slider", {
    name: "Inspect traffic interval",
  })
  fireEvent.change(slider, { target: { value: "0" } })
  expect(slider.getAttribute("aria-valuetext")).toContain("0 requests")
  expect(screen.getByText("11 KB")).toBeDefined()
  const methods = within(screen.getByRole("region", { name: "RPC methods" }))
  const names = () =>
    methods.getAllByText(/^session\//).map((el) => el.textContent)
  expect(names()).toEqual(["session/open", "session/create"])
  click("P95")
  expect(names()).toEqual(["session/create", "session/open"])
  click("Max wait")
  expect(
    methods.getByText("session/create").closest("summary")?.textContent,
  ).toContain("21 ms")
  expect(request).toHaveBeenCalledTimes(1)
})

it("coalesces a slow read across pause and resume and stops polling off screen", async () => {
  const next = Promise.withResolvers<ApiServerDiagnostics>()
  request.mockResolvedValueOnce(snapshot()).mockReturnValueOnce(next.promise)
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false)
  const panel = render(<RpcTrafficSection />)
  await advance(0)
  await advance(5000)
  click("Pause updates")
  await advance(15_000)
  click("Resume updates")
  expect(request).toHaveBeenCalledTimes(2)
  next.resolve(snapshot())
  await advance(0)
  hidden.mockReturnValue(true)
  fireEvent(document, new Event("visibilitychange"))
  await advance(15_000)
  expect(request).toHaveBeenCalledTimes(2)
  hidden.mockReturnValue(false)
  fireEvent(document, new Event("visibilitychange"))
  await advance(0)
  expect(request).toHaveBeenCalledTimes(3)
  panel.unmount()
  await advance(15_000)
  expect(request).toHaveBeenCalledTimes(3)
})

it("keeps the last snapshot on disconnect and replaces it after a server restart", async () => {
  const first = snapshot()
  request
    .mockResolvedValueOnce(first)
    .mockRejectedValueOnce(new Error("Disconnected"))
    .mockResolvedValue({
      ...first,
      rpc: {
        ...first.rpc,
        startedAt: 80_000,
        sampledAt: 81_000,
        history: [],
        methods: {},
        received: { bytes: 0, messages: 0 },
        sent: { bytes: 0, messages: 0 },
        p95Ms: 0,
      },
    })
  render(<RpcTrafficSection />)
  await advance(0)
  await advance(5000)
  expect(screen.getByRole("alert").textContent).toContain(
    "Showing the previous result.",
  )
  expect(screen.getByText("session/open")).toBeDefined()
  click("Retry")
  await advance(0)
  expect(screen.queryByRole("alert")).toBeNull()
  expect(screen.queryByText("session/open")).toBeNull()
  expect(screen.getByText("No requests yet.")).toBeDefined()
})
