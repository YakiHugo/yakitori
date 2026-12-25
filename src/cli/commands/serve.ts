import { existsSync } from "node:fs"
import { join } from "node:path"
import { parseArgs } from "node:util"
import {
  flushRawStdout,
  takeOverStdout,
  writeRawStdout,
} from "../../kernel/output-guard.ts"
import { RuntimeLockHeldError } from "../../kernel/runtime-lock.ts"
import { isLoopbackHost } from "../../server/cors.ts"
import {
  createInProcessServerHost,
  createHttpServerHost,
} from "../../server/server-host.ts"
import { attachStdioRpcTransport } from "../../server/rpc/stdio-transport.ts"
import {
  CliError,
  EXIT_CONNECTION,
  EXIT_OK,
  EXIT_USAGE,
  signalExitCode,
} from "../exit-codes.ts"
import { resolveCliHome } from "../home.ts"

const SERVE_USAGE = `Usage: yakitori serve [options]

Options:
  --listen <url>      Transport URL: ws://127.0.0.1:4141 (default) or stdio://
  --host <host>       Loopback host for ws:// mode (default: 127.0.0.1)
  --port <port>       TCP port for ws:// mode (default: 4141; 0 for ephemeral)
  --home <dir>        Yakitori home directory (default: $YAKITORI_HOME or ~/.yakitori)
  --workspace <dir>   Default workspace directory
  --approval <policy> Approval policy: always_approve | auto_file_tools
  --help              Show this help`

export async function runServeCommand(args: readonly string[]): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: false,
      options: {
        listen: { type: "string" },
        host: { type: "string" },
        port: { type: "string" },
        home: { type: "string" },
        workspace: { type: "string" },
        approval: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    })
  } catch (error) {
    throw new CliError(
      error instanceof Error ? error.message : "Invalid serve arguments.",
      EXIT_USAGE,
      "invalid_arguments",
      error,
    )
  }

  if (parsed.values.help) {
    process.stdout.write(`${SERVE_USAGE}\n`)
    return EXIT_OK
  }

  const approvalPolicy = parseApprovalFlag(parsed.values.approval)
  const home = resolveCliHome(
    typeof parsed.values.home === "string" ? parsed.values.home : undefined,
  )
  const workspace =
    typeof parsed.values.workspace === "string"
      ? parsed.values.workspace
      : undefined
  const listenTarget = parseListenTarget(
    typeof parsed.values.listen === "string" ? parsed.values.listen : undefined,
    typeof parsed.values.host === "string" ? parsed.values.host : undefined,
    typeof parsed.values.port === "string" ? parsed.values.port : undefined,
  )

  if (listenTarget.kind === "stdio") {
    return runStdioServer({
      home,
      ...(workspace === undefined ? {} : { workspace }),
      ...(approvalPolicy === undefined ? {} : { approvalPolicy }),
    })
  }

  return runWsServer({
    host: listenTarget.host,
    port: listenTarget.port,
    home,
    ...(workspace === undefined ? {} : { workspace }),
    ...(approvalPolicy === undefined ? {} : { approvalPolicy }),
  })
}

async function runWsServer(input: {
  readonly host: string
  readonly port: number
  readonly home: string
  readonly workspace?: string
  readonly approvalPolicy?: "always_approve" | "auto_file_tools"
}): Promise<number> {
  const guiStaticDir = resolveGuiStaticDir()
  let host: Awaited<ReturnType<typeof createHttpServerHost>>
  try {
    host = await createHttpServerHost({
      host: input.host,
      port: input.port,
      owner: "serve",
      publishState: true,
      application: {
        rootDir: input.home,
        ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
        ...(input.approvalPolicy === undefined
          ? {}
          : { approvalPolicy: input.approvalPolicy }),
        ...(process.env.YAKITORI_GUI_ORIGIN === undefined
          ? {}
          : {
              allowedOrigins: [process.env.YAKITORI_GUI_ORIGIN],
              attachmentUploadOrigins: [process.env.YAKITORI_GUI_ORIGIN],
            }),
        ...(guiStaticDir === undefined ? {} : { guiStaticDir }),
      },
    })
  } catch (error) {
    if (error instanceof RuntimeLockHeldError) {
      throw new CliError(error.message, EXIT_CONNECTION, "home_busy", error)
    }
    throw error
  }

  process.stderr.write(`Yakitori server listening on ${host.url}\n`)
  process.stderr.write(
    `workspace=${host.application.workspace} mate=${host.application.activeMate.mateId} instance=${host.instanceId}\n`,
  )
  void host.application.probeUserShellEnv().catch(() => {})

  let exitSignal: NodeJS.Signals | undefined
  let shuttingDown = false
  let resolveDone: (() => void) | undefined
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve
  })

  const onSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      host.forceClose()
      process.exit(signalExitCode(signal))
    }
    shuttingDown = true
    exitSignal = signal
    void host
      .close({ interruptActiveTurns: true, interruptReason: `Signal ${signal}` })
      .finally(() => resolveDone?.())
  }
  process.on("SIGINT", onSignal)
  process.on("SIGTERM", onSignal)

  try {
    await done
    return exitSignal ? signalExitCode(exitSignal) : EXIT_OK
  } finally {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
  }
}

async function runStdioServer(input: {
  readonly home: string
  readonly workspace?: string
  readonly approvalPolicy?: "always_approve" | "auto_file_tools"
}): Promise<number> {
  takeOverStdout()
  let host: Awaited<ReturnType<typeof createInProcessServerHost>>
  try {
    host = await createInProcessServerHost({
      application: {
        rootDir: input.home,
        ...(input.workspace === undefined ? {} : { workspace: input.workspace }),
        ...(input.approvalPolicy === undefined
          ? {}
          : { approvalPolicy: input.approvalPolicy }),
        registerWorkspaceProject: false,
      },
    })
  } catch (error) {
    if (error instanceof RuntimeLockHeldError) {
      throw new CliError(error.message, EXIT_CONNECTION, "home_busy", error)
    }
    throw error
  }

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
    await host.close({
      interruptActiveTurns: true,
      interruptReason: exitSignal
        ? `Signal ${exitSignal}`
        : "Stdio transport closed",
    })
    return exitSignal ? signalExitCode(exitSignal) : EXIT_OK
  } finally {
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)
  }
}

type ListenTarget =
  | Readonly<{ kind: "stdio" }>
  | Readonly<{ kind: "ws"; host: string; port: number }>

function parseListenTarget(
  listen: string | undefined,
  hostFlag: string | undefined,
  portFlag: string | undefined,
): ListenTarget {
  if (listen === "stdio://") {
    if (hostFlag !== undefined || portFlag !== undefined) {
      throw new CliError(
        "--host and --port cannot be combined with --listen stdio://.",
        EXIT_USAGE,
        "invalid_arguments",
      )
    }
    return { kind: "stdio" }
  }
  if (listen !== undefined) {
    let url: URL
    try {
      url = new URL(listen)
    } catch (cause) {
      throw new CliError(
        `Invalid --listen URL: ${listen}`,
        EXIT_USAGE,
        "invalid_arguments",
        cause,
      )
    }
    if (url.protocol !== "ws:" && url.protocol !== "http:") {
      throw new CliError(
        `Unsupported --listen protocol "${url.protocol}". Expected ws://127.0.0.1:<port> or stdio://.`,
        EXIT_USAGE,
        "invalid_arguments",
      )
    }
    if (!isLoopbackHost(url.hostname)) {
      throw new CliError(
        `Refusing to bind the Yakitori server to non-loopback host "${url.hostname}": the server has no authentication mechanism and must bind a loopback address.`,
        EXIT_USAGE,
        "invalid_arguments",
      )
    }
    const port = url.port === "" ? 4141 : Number(url.port)
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new CliError(
        `Invalid port in --listen URL: ${listen}`,
        EXIT_USAGE,
        "invalid_arguments",
      )
    }
    return { kind: "ws", host: url.hostname, port }
  }
  const host = hostFlag ?? process.env.HOST ?? "127.0.0.1"
  if (!isLoopbackHost(host)) {
    throw new CliError(
      `Refusing to bind the Yakitori server to non-loopback host "${host}": the server has no authentication mechanism and must bind a loopback address.`,
      EXIT_USAGE,
      "invalid_arguments",
    )
  }
  const portRaw = portFlag ?? process.env.PORT ?? "4141"
  const port = Number(portRaw)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new CliError(
      `Invalid port: ${portRaw}`,
      EXIT_USAGE,
      "invalid_arguments",
    )
  }
  return { kind: "ws", host, port }
}

function parseApprovalFlag(
  value: unknown,
): "always_approve" | "auto_file_tools" | undefined {
  if (value === undefined) return undefined
  if (value === "always_approve" || value === "auto_file_tools") return value
  throw new CliError(
    `Unsupported --approval value "${String(value)}". Expected always_approve or auto_file_tools.`,
    EXIT_USAGE,
    "invalid_arguments",
  )
}

function resolveGuiStaticDir(): string | undefined {
  const configured = process.env.YAKITORI_GUI_DIR
  if (configured !== undefined) return configured
  const built = join(process.cwd(), "dist", "gui")
  return existsSync(built) ? built : undefined
}
