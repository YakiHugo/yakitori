import { StringDecoder } from "node:string_decoder"
import { parseArgs } from "node:util"
import {
  flushRawStdout,
  takeOverStdout,
  writeRawStdout,
} from "../../kernel/output-guard.ts"
import type { ApiServerDiagnostics } from "../../protocol/application.ts"
import { rpcUrl } from "../../shared/rpc-client.ts"
import { rpcReport } from "../../shared/rpc-report.ts"
import {
  probeServerConnection,
  requireServerConnection,
  validateLocalServerUrl,
} from "../connection.ts"
import {
  CliError,
  EXIT_CONNECTION,
  EXIT_OK,
  EXIT_USAGE,
  signalExitCode,
} from "../exit-codes.ts"
import { resolveCliHome, sessionStoreRootForHome } from "../home.ts"
import {
  isProcessAlive,
  readPersistedServerState,
} from "../../server/server-state.ts"
import { attachStdioRpcTransport } from "../../server/rpc/stdio-transport.ts"

const RPC_USAGE = `Usage: yakitori rpc <subcommand> [options]

Subcommands:
  stats [server-url] [--json | --summary] [--home <dir>] [--server <url>]
  stdio [--home <dir>] [--server <url> | --standalone]`

export async function runRpcCommand(args: readonly string[]): Promise<number> {
  const [subcommand, ...rest] = args
  if (subcommand === undefined || subcommand === "--help" || subcommand === "-h") {
    process.stdout.write(`${RPC_USAGE}\n`)
    return EXIT_OK
  }
  if (subcommand === "stats") return runRpcStats(rest)
  if (subcommand === "stdio") return runRpcStdio(rest)
  throw new CliError(
    `Unknown rpc subcommand "${subcommand}".\n${RPC_USAGE}`,
    EXIT_USAGE,
    "invalid_arguments",
  )
}

async function runRpcStats(args: readonly string[]): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        home: { type: "string" },
        server: { type: "string" },
        json: { type: "boolean" },
        summary: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    })
  } catch (error) {
    throw new CliError(
      error instanceof Error ? error.message : "Invalid rpc stats arguments.",
      EXIT_USAGE,
      "invalid_arguments",
      error,
    )
  }
  if (parsed.values.help) {
    process.stdout.write(`${RPC_USAGE}\n`)
    return EXIT_OK
  }
  if (
    parsed.positionals.length > 1 ||
    (parsed.values.json && parsed.values.summary)
  ) {
    throw new CliError(
      "Usage: yakitori rpc stats [server-url] [--json | --summary]",
      EXIT_USAGE,
      "invalid_arguments",
    )
  }
  const machineOutput =
    parsed.values.json === true || parsed.values.summary === true
  if (machineOutput) takeOverStdout()

  const home = resolveCliHome(
    typeof parsed.values.home === "string" ? parsed.values.home : undefined,
  )
  const server =
    typeof parsed.values.server === "string"
      ? parsed.values.server
      : parsed.positionals[0]

  const connection = await requireServerConnection({
    home,
    ...(server === undefined ? {} : { server }),
    allowAutostart: false,
    clientName: "yakitori-rpc-stats",
  })
  try {
    const diagnostics = await connection.client.request(
      "server/diagnostics",
      {},
    )
    if (!diagnostics.rpc) {
      throw new CliError(
        "This server has no RPC statistics.",
        EXIT_CONNECTION,
        "diagnostics_unavailable",
      )
    }
    if (parsed.values.summary) {
      await writeRawStdout(`${JSON.stringify(rpcReport(diagnostics))}\n`)
      await flushRawStdout()
    } else if (parsed.values.json) {
      await writeRawStdout(`${JSON.stringify(diagnostics)}\n`)
      await flushRawStdout()
    } else {
      displayDiagnostics(diagnostics)
    }
    return EXIT_OK
  } finally {
    await connection.close()
  }
}

async function runRpcStdio(args: readonly string[]): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: false,
      options: {
        home: { type: "string" },
        server: { type: "string" },
        standalone: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    })
  } catch (error) {
    throw new CliError(
      error instanceof Error ? error.message : "Invalid rpc stdio arguments.",
      EXIT_USAGE,
      "invalid_arguments",
      error,
    )
  }
  if (parsed.values.help) {
    process.stdout.write(`${RPC_USAGE}\n`)
    return EXIT_OK
  }
  if (parsed.values.server !== undefined && parsed.values.standalone) {
    throw new CliError(
      "--server and --standalone cannot be combined.",
      EXIT_USAGE,
      "invalid_arguments",
    )
  }

  takeOverStdout()
  const home = resolveCliHome(
    typeof parsed.values.home === "string" ? parsed.values.home : undefined,
  )
  const explicitServer =
    typeof parsed.values.server === "string" ? parsed.values.server : undefined

  if (explicitServer !== undefined) {
    validateLocalServerUrl(explicitServer)
    return bridgeStdioToWebsocket(explicitServer)
  }

  if (!parsed.values.standalone) {
    const state = await readPersistedServerState(sessionStoreRootForHome(home))
    if (state !== undefined && isProcessAlive(state.pid)) {
      const probe = await probeServerConnection({
        home,
        allowAutostart: false,
        clientName: "yakitori-rpc-stdio-probe",
      })
      if (probe.kind === "connected") {
        const endpoint = probe.connection.endpoint
        await probe.connection.close()
        if (endpoint !== undefined) {
          return bridgeStdioToWebsocket(endpoint)
        }
      }
    }
  }

  const { createInProcessServerHost } = await import(
    "../../server/server-host.ts"
  )
  const host = await createInProcessServerHost({
    application: { rootDir: home, registerWorkspaceProject: false },
  })
  const transport = attachStdioRpcTransport({
    processor: host.rpc.processor,
    writeFrame: (frame) => writeRawStdout(frame),
    flushOutput: () => flushRawStdout(),
  })
  let exitSignal: NodeJS.Signals | undefined
  const onSignal = (signal: NodeJS.Signals): void => {
    exitSignal ??= signal
    void transport.close()
  }
  process.on("SIGINT", onSignal)
  process.on("SIGTERM", onSignal)
  try {
    await transport.closed
    await host.close({ interruptActiveTurns: true })
    return exitSignal ? signalExitCode(exitSignal) : EXIT_OK
  } finally {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
  }
}

async function bridgeStdioToWebsocket(endpoint: string): Promise<number> {
  const wsUrl = rpcUrl(endpoint)
  const ws = new WebSocket(wsUrl)
  await new Promise<void>((resolve, reject) => {
    const onOpen = (): void => {
      cleanup()
      resolve()
    }
    const onError = (event: Event): void => {
      cleanup()
      reject(
        new CliError(
          `Could not connect to Yakitori server at ${endpoint}.`,
          EXIT_CONNECTION,
          "connection_failed",
          event,
        ),
      )
    }
    const cleanup = (): void => {
      ws.removeEventListener("open", onOpen)
      ws.removeEventListener("error", onError)
    }
    ws.addEventListener("open", onOpen)
    ws.addEventListener("error", onError)
  })

  const decoder = new StringDecoder("utf8")
  let buffer = ""
  let exitSignal: NodeJS.Signals | undefined
  let resolveClosed: (() => void) | undefined
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve
  })

  const closeBridge = (): void => {
    process.stdin.off("data", onStdinData)
    process.stdin.off("end", closeBridge)
    process.stdin.off("close", closeBridge)
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close()
    }
    void flushRawStdout().finally(() => resolveClosed?.())
  }

  const sendLine = (raw: string): void => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw
    if (line.trim().length === 0) return
    if (ws.readyState === WebSocket.OPEN) ws.send(line)
  }

  const onStdinData = (chunk: Buffer | string): void => {
    buffer += typeof chunk === "string" ? chunk : decoder.write(chunk)
    let index = buffer.indexOf("\n")
    while (index !== -1) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      sendLine(line)
      index = buffer.indexOf("\n")
    }
  }

  ws.addEventListener("message", (event) => {
    const text = typeof event.data === "string" ? event.data : ""
    if (text.length > 0) {
      void writeRawStdout(`${text}\n`).catch(() => closeBridge())
    }
  })
  ws.addEventListener("close", closeBridge)
  ws.addEventListener("error", closeBridge)

  const onSignal = (signal: NodeJS.Signals): void => {
    exitSignal ??= signal
    closeBridge()
  }
  process.on("SIGINT", onSignal)
  process.on("SIGTERM", onSignal)
  process.stdin.on("data", onStdinData)
  process.stdin.once("end", () => {
    buffer += decoder.end()
    if (buffer.length > 0) {
      sendLine(buffer)
      buffer = ""
    }
    closeBridge()
  })
  process.stdin.once("close", closeBridge)
  process.stdin.resume()

  try {
    await closed
    return exitSignal ? signalExitCode(exitSignal) : EXIT_OK
  } finally {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
  }
}

function displayDiagnostics({ gauges, rpc }: ApiServerDiagnostics) {
  const methods = Object.entries(rpc.methods)
  const overloads = methods.reduce((sum, [, m]) => sum + m.overloaded, 0)
  process.stdout.write(
    `RPC in flight ${gauges.rpc_inflight_requests}/${gauges.rpc_inflight_limit}, peak ${gauges.rpc_peak_inflight_requests}, queued ${gauges.rpc_queued_requests}, overload rejections ${overloads}\n`,
  )
  process.stdout.write(
    `Server received ${rpc.received.bytes} B in ${rpc.received.messages} messages and sent ${rpc.sent.bytes} B in ${rpc.sent.messages} messages (UTF-8 JSON)\n`,
  )
  process.stdout.write(
    `WebSocket peak backlog ${gauges.ws_peak_queued_frames} frames, overflow disconnects ${gauges.ws_queue_overflows}\n`,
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
}
