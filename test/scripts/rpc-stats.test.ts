import { execFile } from "node:child_process"
import { once } from "node:events"
import { promisify } from "node:util"
import { expect, it } from "vitest"
import { createYakitoriHttpServer } from "../../src/server/http.ts"
import { rpcReport } from "../../src/shared/rpc-report.ts"
import { createFakeHandlers } from "../server/rpc/testkit.ts"

it("exports a compact summary of the current server without process details or unrelated gauges", async () => {
  const server = createYakitoriHttpServer({
    handlers: createFakeHandlers(),
    diagnostics: () => ({ private_marker: 1234 }),
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  try {
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("No port")
    const { stdout } = await promisify(execFile)(process.execPath, [
      "scripts/rpc-stats.ts",
      `http://127.0.0.1:${address.port}`,
      "--summary",
    ])
    const report = JSON.parse(stdout)
    expect(report).toMatchObject({
      pressure: { connections: 1, overflowDisconnects: 0 },
      methods: [{ method: "initialize", requests: 1 }],
      totals: { requests: 1, responses: 1 },
      recent: { startedAt: report.startedAt, requests: 1 },
    })
    expect(stdout).not.toMatch(/private_marker|127\.0\.0\.1|process|history/)
  } finally {
    await promisify(server.close.bind(server))()
  }
})

it("keeps exact totals, slow and failed calls, and the recent interval when omitting low-volume rows", () => {
  const call = {
    requests: 1,
    responses: 1,
    errors: 0,
    overloaded: 0,
    discarded: 0,
    requestBytes: 1,
    responseBytes: 1,
    meanMs: 0.001,
    p95Ms: 0.001,
    maxMs: 0.001,
    meanWaitMs: 0,
    maxWaitMs: 0,
  }
  const report = rpcReport({
    process: {
      id: 1,
      uptimeSeconds: 305,
      residentMemoryBytes: 10,
      heapUsedBytes: 5,
    },
    gauges: {},
    rpc: {
      startedAt: 0,
      sampledAt: 305_100,
      bucketMs: 5000,
      p95Ms: 0.002,
      received: { messages: 24, bytes: 24 },
      sent: { messages: 28, bytes: 1138 },
      methods: {
        ...Object.fromEntries(
          Array.from({ length: 19 }, (_, i) => [`read/${i}`, call]),
        ),
        heavy: { ...call, responseBytes: 1000 },
        slow: {
          ...call,
          p95Ms: 250,
          meanMs: 250,
          maxMs: 250,
        },
        queued: { ...call, meanWaitMs: 0.0002, maxWaitMs: 0.0002 },
        failed: { ...call, errors: 1, overloaded: 1 },
        dropped: {
          ...call,
          responses: 0,
          responseBytes: 0,
          meanMs: 0,
          p95Ms: 0,
          maxMs: 0,
          discarded: 1,
        },
      },
      pushes: {
        first: { bytes: 2, messages: 1 },
        second: { bytes: 1, messages: 1 },
        frequent: { bytes: 15, messages: 2 },
        large: { bytes: 98, messages: 1 },
      },
      history: [
        {
          startedAt: 300_000,
          requests: 3,
          errors: 1,
          receivedBytes: 3,
          sentBytes: 15,
        },
        {
          startedAt: 305_000,
          requests: 1,
          errors: 0,
          receivedBytes: 1,
          sentBytes: 1,
        },
      ],
    },
  })
  expect(report.totals).toMatchObject({
    requests: 24,
    responses: 23,
    errors: 1,
    overloaded: 1,
    discarded: 1,
    p95Ms: 0.002,
    sentBytes: 1138,
    receivedBytes: 24,
    pushMessages: 5,
    pushBytes: 116,
  })
  expect(report.recent).toEqual({
    startedAt: "1970-01-01T00:05:00.000Z",
    requests: 4,
    errors: 1,
    receivedBytes: 4,
    sentBytes: 16,
  })
  expect(report.methods).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ method: "heavy", responseBytes: 1000 }),
      expect.objectContaining({ method: "slow", p95Ms: 250 }),
      expect.objectContaining({ method: "queued", maxWaitMs: 0.0002 }),
      expect.objectContaining({ method: "failed", errors: 1 }),
      expect.objectContaining({ method: "dropped", discarded: 1 }),
    ]),
  )
  expect(report.omittedMethods).toBeGreaterThan(0)
  expect(
    new Set(report.methods.map((row) => row.method)).size +
      report.omittedMethods,
  ).toBe(24)
  expect(report.pushes.map((row) => row.method)).toEqual(
    expect.arrayContaining(["large", "frequent"]),
  )
  expect(report.omittedPushes).toBeGreaterThan(0)
})
