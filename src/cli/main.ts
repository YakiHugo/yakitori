#!/usr/bin/env node
import packageJson from "../../package.json" with { type: "json" }
import {
  flushRawStdout,
  installStdioErrorHandlers,
  isStdoutTakenOver,
  writeRawStdout,
} from "../kernel/output-guard.ts"
import { CliError, EXIT_FAILED, EXIT_OK, EXIT_USAGE } from "./exit-codes.ts"

const MAIN_USAGE = `Yakitori CLI (${packageJson.version})

Usage: yakitori <command> [options]

Commands:
  serve    Run the Yakitori server (ws:// or stdio://)
  exec     Run a non-interactive prompt and exit
  session  List, inspect, or export sessions
  status   Show the running Yakitori server for a home directory
  rpc      Inspect RPC diagnostics or bridge stdio JSON-RPC

Global options:
  -h, --help     Show help
  -v, --version  Show version`

export async function runCli(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
  const disposeStdio = installStdioErrorHandlers()
  const [command, ...rest] = argv
  try {
    if (
      command === undefined ||
      command === "--help" ||
      command === "-h" ||
      command === "help"
    ) {
      process.stdout.write(`${MAIN_USAGE}\n`)
      return EXIT_OK
    }
    if (command === "--version" || command === "-v") {
      process.stdout.write(`${packageJson.version}\n`)
      return EXIT_OK
    }
    if (command === "serve") {
      const { runServeCommand } = await import("./commands/serve.ts")
      return await runServeCommand(rest)
    }
    if (command === "status") {
      const { runStatusCommand } = await import("./commands/status.ts")
      return await runStatusCommand(rest)
    }
    if (command === "session") {
      const { runSessionCommand } = await import("./commands/session.ts")
      return await runSessionCommand(rest)
    }
    if (command === "rpc") {
      const { runRpcCommand } = await import("./commands/rpc.ts")
      return await runRpcCommand(rest)
    }
    if (command === "exec") {
      const { runExecCommand } = await import("./commands/exec.ts")
      return await runExecCommand(rest)
    }
    throw new CliError(
      `Unknown command "${command}". Run "yakitori --help" for usage.`,
      EXIT_USAGE,
      "unknown_command",
    )
  } catch (error) {
    const cliError =
      error instanceof CliError
        ? error
        : new CliError(
            error instanceof Error ? error.message : String(error),
            EXIT_FAILED,
            "internal_error",
            error,
          )
    const wantsJson = rest.includes("--json")
    if (wantsJson && isStdoutTakenOver()) {
      await writeRawStdout(
        `${JSON.stringify({
          version: 1,
          ok: false,
          error: { code: cliError.code, message: cliError.message },
        })}\n`,
      ).catch(() => {})
      await flushRawStdout().catch(() => {})
    } else {
      process.stderr.write(`yakitori: ${cliError.message}\n`)
    }
    return cliError.exitCode
  } finally {
    disposeStdio()
  }
}

if (import.meta.main) {
  const code = await runCli()
  process.exitCode = code
}
