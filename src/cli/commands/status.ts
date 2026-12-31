import { parseArgs } from "node:util"
import {
  flushRawStdout,
  takeOverStdout,
  writeRawStdout,
} from "../../kernel/output-guard.ts"
import { probeServerConnection } from "../connection.ts"
import { CliError, EXIT_OK, EXIT_USAGE } from "../exit-codes.ts"
import { resolveCliHome } from "../home.ts"

const STATUS_USAGE = `Usage: yakitori status [options]

Options:
  --home <dir>     Yakitori home directory
  --server <url>   Check an explicit server URL instead of local discovery
  --json           Output JSON
  --help           Show this help`

export async function runStatusCommand(
  args: readonly string[],
): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: false,
      options: {
        home: { type: "string" },
        server: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    })
  } catch (error) {
    throw new CliError(
      error instanceof Error ? error.message : "Invalid status arguments.",
      EXIT_USAGE,
      "invalid_arguments",
      error,
    )
  }

  if (parsed.values.help) {
    process.stdout.write(`${STATUS_USAGE}\n`)
    return EXIT_OK
  }

  const json = parsed.values.json === true
  if (json) takeOverStdout()

  const home = resolveCliHome(
    typeof parsed.values.home === "string" ? parsed.values.home : undefined,
  )
  const server =
    typeof parsed.values.server === "string" ? parsed.values.server : undefined

  const probe = await probeServerConnection({
    home,
    ...(server === undefined ? {} : { server }),
    allowAutostart: false,
    clientName: "yakitori-status",
  })

  if (probe.kind === "connected") {
    try {
      const payload = {
        status: "running",
        home,
        mode: probe.connection.mode,
        ...(probe.connection.endpoint === undefined
          ? {}
          : { endpoint: probe.connection.endpoint }),
        ...(probe.connection.state === undefined
          ? {}
          : {
              pid: probe.connection.state.pid,
              owner: probe.connection.state.owner,
              startedAt: probe.connection.state.startedAt,
            }),
        instanceId: probe.connection.serverInfo.instanceId,
        protocolVersion: probe.connection.serverInfo.protocolVersion,
        userAgent: probe.connection.serverInfo.userAgent,
        capabilities: probe.connection.serverInfo.capabilities,
      }
      if (json) {
        await writeRawStdout(`${JSON.stringify(payload)}\n`)
        await flushRawStdout()
      } else {
        const owner = probe.connection.state?.owner ?? probe.connection.mode
        const pid =
          probe.connection.state?.pid !== undefined
            ? ` (pid ${probe.connection.state.pid})`
            : ""
        process.stdout.write(
          `running [${owner}]${pid} ${probe.connection.endpoint ?? "in-process"}\n`,
        )
      }
      return EXIT_OK
    } finally {
      await probe.connection.close()
    }
  }

  const payload = {
    status: probe.reason,
    home,
    ...(probe.lock === undefined
      ? {}
      : {
          lock: {
            pid: probe.lock.ownerPid,
            mode: probe.lock.mode,
            startedAt: probe.lock.startedAt,
          },
        }),
  }
  if (json) {
    await writeRawStdout(`${JSON.stringify(payload)}\n`)
    await flushRawStdout()
  } else {
    const pid =
      probe.lock !== undefined ? ` (pid ${probe.lock.ownerPid})` : ""
    process.stdout.write(`${probe.reason}${pid}\n`)
  }
  return EXIT_OK
}
