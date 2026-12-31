import { parseArgs } from "node:util"
import type { ApiServerDiagnostics } from "../src/protocol/application.ts"
import { createAppRpcClient } from "../src/shared/rpc-client.ts"
import { rpcReport } from "../src/shared/rpc-report.ts"

function display({ gauges, rpc }: ApiServerDiagnostics) {
  const methods = Object.entries(rpc.methods)
  const overloads = methods.reduce((sum, [, m]) => sum + m.overloaded, 0)
  console.log(
    `RPC in flight ${gauges.rpc_inflight_requests}/${gauges.rpc_inflight_limit}, peak ${gauges.rpc_peak_inflight_requests}, queued ${gauges.rpc_queued_requests}, overload rejections ${overloads}`,
  )
  console.log(
    `Server received ${rpc.received.bytes} B in ${rpc.received.messages} messages and sent ${rpc.sent.bytes} B in ${rpc.sent.messages} messages (UTF-8 JSON)`,
  )
  console.log(
    `WebSocket peak backlog ${gauges.ws_peak_queued_frames} frames, overflow disconnects ${gauges.ws_queue_overflows}`,
  )
  const ms = (value: number) => Number(value.toFixed(3))
  console.table(
    methods
      .sort(([, a], [, b]) => b.responseBytes - a.responseBytes)
      .map(([method, m]) => ({
        method,
        calls: m.requests,
        replies: m.responses,
        errors: m.errors,
        busy: m.overloaded,
        discarded: m.discarded,
        inBytes: m.requestBytes,
        outBytes: m.responseBytes,
        meanMs: ms(m.meanMs),
        p95Ms: ms(m.p95Ms),
        maxMs: ms(m.maxMs),
        meanWaitMs: ms(m.meanWaitMs),
        maxWaitMs: ms(m.maxWaitMs),
      })),
  )
  if (Object.keys(rpc.pushes).length)
    console.table(
      Object.entries(rpc.pushes)
        .sort(([, a], [, b]) => b.bytes - a.bytes)
        .map(([method, counts]) => ({ method, ...counts })),
    )
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { json: { type: "boolean" }, summary: { type: "boolean" } },
})
if (positionals.length > 1 || (values.json && values.summary))
  throw new Error("Usage: pnpm rpc:stats [server-url] [--json | --summary]")
const apiBase = positionals[0] ?? `http://127.0.0.1:${process.env.PORT ?? 4141}`
const client = createAppRpcClient({
  apiBase,
  clientName: "yakitori-rpc-stats",
  experimentalApi: true,
  reconnect: false,
  unrefTimers: true,
})
try {
  const diagnostics = await client.request("server/diagnostics", {})
  if (!diagnostics.rpc) throw new Error("This server has no RPC statistics.")
  if (values.summary) console.log(JSON.stringify(rpcReport(diagnostics)))
  else if (values.json) console.log(JSON.stringify(diagnostics))
  else display(diagnostics)
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
} finally {
  client.close()
}
