import { expect, it, vi } from "vitest"
import { INTERNAL_ERROR } from "../../../src/server/rpc/messages.ts"
import { RpcTraffic } from "../../../src/server/rpc/traffic.ts"

it("attributes requests and replies to their own intervals and expires only the rolling history", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(12_345)
  try {
    const traffic = new RpcTraffic()
    const request = traffic.receive("读", "session/read")
    if (!request) throw new Error("Missing request")
    clock.mockReturnValue(20_000)
    traffic.respond(request, "error", 7_655, INTERNAL_ERROR)
    traffic.send("🍣", "session/event")
    const snapshot = traffic.snapshot()
    expect(snapshot).toMatchObject({
      startedAt: 12_345,
      sampledAt: 20_000,
      bucketMs: 5_000,
      history: [
        {
          startedAt: 10_000,
          receivedBytes: 3,
          sentBytes: 0,
          requests: 1,
          errors: 0,
        },
        {
          startedAt: 15_000,
          receivedBytes: 0,
          sentBytes: 0,
          requests: 0,
          errors: 0,
        },
        {
          startedAt: 20_000,
          receivedBytes: 0,
          sentBytes: 9,
          requests: 0,
          errors: 1,
        },
      ],
    })

    clock.mockReturnValue(310_000)
    traffic.receive("ok")
    const next = traffic.snapshot()
    expect(next.history).toHaveLength(60)
    expect(next.history[0]?.startedAt).toBe(15_000)
    expect(next.history[1]).toEqual(snapshot.history[2])
    expect(next.history.at(-1)).toEqual({
      startedAt: 310_000,
      receivedBytes: 2,
      sentBytes: 0,
      requests: 0,
      errors: 0,
    })

    clock.mockReturnValue(86_400_000)
    const idle = traffic.snapshot()
    expect(idle.history).toHaveLength(60)
    expect(
      idle.history.every(
        (sample) =>
          !sample.receivedBytes &&
          !sample.sentBytes &&
          !sample.requests &&
          !sample.errors,
      ),
    ).toBe(true)
    expect(idle.received).toEqual({ messages: 2, bytes: 5 })
    expect(idle.sent).toEqual(snapshot.sent)
    expect(idle.methods).toEqual(snapshot.methods)
  } finally {
    clock.mockRestore()
  }
})

it("takes the global P95 across completed responses regardless of method volume", () => {
  const traffic = new RpcTraffic()
  expect(traffic.snapshot().p95Ms).toBe(0)
  for (let i = 0; i < 100; i++) {
    const request = traffic.receive(
      "{}",
      i === 0 ? "session/read" : "server/ping",
    )
    if (!request) throw new Error("Missing request")
    traffic.respond(request, "{}", i === 0 ? 100 : 2)
  }
  const { methods, p95Ms } = traffic.snapshot()
  expect(methods["session/read"]?.p95Ms).toBeGreaterThanOrEqual(100)
  expect(p95Ms).toBeCloseTo(2, 1)
})
