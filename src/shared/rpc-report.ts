import type { ApiServerDiagnostics } from "../protocol/application.ts"

// Two contributors per metric keep the pasted report bounded even when
// the busiest methods, slowest calls and errors come from different paths.
function leaders<T>(rows: T[], ...scores: ((row: T) => number)[]) {
  const selected = new Set<T>()
  for (const score of scores) {
    const ranked = rows
      .filter((row) => score(row) > 0)
      .sort((a, b) => score(b) - score(a))
    for (const row of ranked.slice(0, 2)) selected.add(row)
  }
  return [...selected]
}

export function rpcReport({ rpc, gauges }: ApiServerDiagnostics) {
  const methods = Object.entries(rpc.methods)
  const pushes = Object.entries(rpc.pushes)
  const totals = {
    requests: 0,
    responses: 0,
    errors: 0,
    overloaded: 0,
    discarded: 0,
    p95Ms: rpc.p95Ms,
    receivedBytes: rpc.received.bytes,
    sentBytes: rpc.sent.bytes,
    pushMessages: 0,
    pushBytes: 0,
  }
  for (const [, row] of methods) {
    totals.requests += row.requests
    totals.responses += row.responses
    totals.errors += row.errors
    totals.overloaded += row.overloaded
    totals.discarded += row.discarded
  }
  for (const [, row] of pushes) {
    totals.pushMessages += row.messages
    totals.pushBytes += row.bytes
  }
  const recent = {
    startedAt: new Date(
      Math.max(rpc.startedAt, rpc.history[0]?.startedAt ?? rpc.sampledAt),
    ).toISOString(),
    requests: 0,
    errors: 0,
    receivedBytes: 0,
    sentBytes: 0,
  }
  for (const bucket of rpc.history) {
    recent.requests += bucket.requests
    recent.errors += bucket.errors
    recent.receivedBytes += bucket.receivedBytes
    recent.sentBytes += bucket.sentBytes
  }
  const topMethods = leaders(
    methods,
    ([, m]) => m.requestBytes + m.responseBytes,
    ([, m]) => m.requests,
    ([, m]) => m.p95Ms,
    ([, m]) => m.maxWaitMs,
    ([, m]) => m.errors,
    ([, m]) => m.overloaded + m.discarded,
  )
  const topPushes = leaders(
    pushes,
    ([, p]) => p.bytes,
    ([, p]) => p.messages,
  )

  return {
    scope:
      "Yakitori RPC since server start, excluding diagnostic reads. UTF-8 JSON bytes before WebSocket framing. Sent bytes include pushes. Server latency includes queue wait. Errors include overloads.",
    startedAt: new Date(rpc.startedAt).toISOString(),
    sampledAt: new Date(rpc.sampledAt).toISOString(),
    totals,
    recent,
    pressure: {
      connections: gauges.rpc_connections,
      inFlight: gauges.rpc_inflight_requests,
      inFlightLimit: gauges.rpc_inflight_limit,
      peakInFlight: gauges.rpc_peak_inflight_requests,
      queued: gauges.rpc_queued_requests,
      pendingServerRequests: gauges.pending_server_requests,
      peakQueuedFrames: gauges.ws_peak_queued_frames,
      overflowDisconnects: gauges.ws_queue_overflows,
    },
    methods: topMethods.map(([method, m]) => ({
      method,
      requests: m.requests,
      responses: m.responses,
      requestBytes: m.requestBytes,
      responseBytes: m.responseBytes,
      errors: m.errors,
      overloaded: m.overloaded,
      discarded: m.discarded,
      meanMs: Number(m.meanMs.toPrecision(4)),
      p95Ms: m.p95Ms,
      maxMs: m.maxMs,
      meanWaitMs: Number(m.meanWaitMs.toPrecision(4)),
      maxWaitMs: Number(m.maxWaitMs.toPrecision(4)),
    })),
    omittedMethods: methods.length - topMethods.length,
    pushes: topPushes.map(([method, p]) => ({
      method,
      messages: p.messages,
      bytes: p.bytes,
    })),
    omittedPushes: pushes.length - topPushes.length,
  }
}
