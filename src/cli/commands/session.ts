import { parseArgs } from "node:util"
import {
  flushRawStdout,
  takeOverStdout,
  writeRawStdout,
} from "../../kernel/output-guard.ts"
import {
  defaultSessionDatabasePath,
  exportReadOnlySessionLines,
  listReadOnlySessions,
  type ReadOnlyExportFormat,
  readReadOnlySession,
} from "../../server/readonly-sessions.ts"
import { probeServerConnection } from "../connection.ts"
import { CliError, EXIT_FAILED, EXIT_OK, EXIT_USAGE } from "../exit-codes.ts"
import { resolveCliHome, sessionStoreRootForHome } from "../home.ts"

const SESSION_USAGE = `Usage: yakitori session <subcommand> [options]

Subcommands:
  list [--limit <n>] [--archived] [--home <dir>] [--server <url>] [--json]
  read <session-id> [--home <dir>] [--server <url>] [--json]
  export <session-id> [--format jsonl|markdown] [--home <dir>] [--database <path>]`

export async function runSessionCommand(
  args: readonly string[],
): Promise<number> {
  const [subcommand, ...rest] = args
  if (
    subcommand === undefined ||
    subcommand === "--help" ||
    subcommand === "-h"
  ) {
    process.stdout.write(`${SESSION_USAGE}\n`)
    return EXIT_OK
  }
  if (subcommand === "list") return runSessionList(rest)
  if (subcommand === "read") return runSessionRead(rest)
  if (subcommand === "export") return runSessionExport(rest)
  throw new CliError(
    `Unknown session subcommand "${subcommand}".\n${SESSION_USAGE}`,
    EXIT_USAGE,
    "invalid_arguments",
  )
}

async function runSessionList(args: readonly string[]): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: false,
      options: {
        home: { type: "string" },
        server: { type: "string" },
        limit: { type: "string" },
        archived: { type: "boolean" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    })
  } catch (error) {
    throw new CliError(
      error instanceof Error
        ? error.message
        : "Invalid session list arguments.",
      EXIT_USAGE,
      "invalid_arguments",
      error,
    )
  }
  if (parsed.values.help) {
    process.stdout.write(`${SESSION_USAGE}\n`)
    return EXIT_OK
  }
  const limit =
    typeof parsed.values.limit === "string"
      ? Number(parsed.values.limit)
      : 50
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new CliError(
      "Expected --limit to be an integer between 1 and 200.",
      EXIT_USAGE,
      "invalid_arguments",
    )
  }
  const archived = parsed.values.archived === true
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
    clientName: "yakitori-session-list",
  })

  if (probe.kind === "connected") {
    try {
      const response = await probe.connection.client.request("workbench/list", {
        limit,
        ...(archived ? { archived: true } : {}),
      })
      const sessions = response.sessions.map((session) => ({
        ...session,
        engine: "yakitori" as const,
      }))
      if (json) {
        await writeRawStdout(`${JSON.stringify({ source: "rpc", sessions })}\n`)
        await flushRawStdout()
      } else {
        for (const session of sessions) {
          process.stdout.write(
            `${session.id}\t${session.status}\t${session.title ?? "(untitled)"}\t${session.updatedAt}\n`,
          )
        }
      }
      return EXIT_OK
    } finally {
      await probe.connection.close()
    }
  }

  // No live server running: read directly from SQLite in read-only mode so
  // listing never acquires runtime.lock or mutates projects/state.
  const dbPath = defaultSessionDatabasePath(sessionStoreRootForHome(home))
  const sessions = listReadOnlySessions(dbPath, { limit, archived })
  if (json) {
    await writeRawStdout(`${JSON.stringify({ source: "sqlite", sessions })}\n`)
    await flushRawStdout()
  } else {
    for (const session of sessions) {
      process.stdout.write(
        `${session.id}\tidle\t${session.title ?? "(untitled)"}\t${session.updatedAt}\n`,
      )
    }
  }
  return EXIT_OK
}

async function runSessionRead(args: readonly string[]): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        home: { type: "string" },
        server: { type: "string" },
        json: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    })
  } catch (error) {
    throw new CliError(
      error instanceof Error
        ? error.message
        : "Invalid session read arguments.",
      EXIT_USAGE,
      "invalid_arguments",
      error,
    )
  }
  if (parsed.values.help) {
    process.stdout.write(`${SESSION_USAGE}\n`)
    return EXIT_OK
  }
  const sessionId = parsed.positionals[0]
  if (sessionId === undefined || parsed.positionals.length > 1) {
    throw new CliError(
      "Usage: yakitori session read <session-id> [--json]",
      EXIT_USAGE,
      "invalid_arguments",
    )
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
    clientName: "yakitori-session-read",
  })

  if (probe.kind === "connected") {
    try {
      const response = await probe.connection.client.request("session/read", {
        sessionId,
      })
      if (json) {
        await writeRawStdout(
          `${JSON.stringify({ source: "rpc", session: response.session })}\n`,
        )
        await flushRawStdout()
      } else {
        const s = response.session
        process.stdout.write(
          `${s.id}\nstatus: ${s.status}\ntitle: ${s.title ?? "(untitled)"}\nrollout: ${s.rolloutId}\nupdated: ${s.updatedAt}\n`,
        )
      }
      return EXIT_OK
    } finally {
      await probe.connection.close()
    }
  }

  const dbPath = defaultSessionDatabasePath(sessionStoreRootForHome(home))
  const session = readReadOnlySession(dbPath, sessionId)
  if (session === undefined) {
    throw new CliError(
      `Session ${sessionId} was not found.`,
      EXIT_FAILED,
      "session_not_found",
    )
  }
  if (json) {
    await writeRawStdout(`${JSON.stringify({ source: "sqlite", session })}\n`)
    await flushRawStdout()
  } else {
    process.stdout.write(
      `${session.id}\nstatus: idle\ntitle: ${session.title ?? "(untitled)"}\nrollout: ${session.rolloutId}\nupdated: ${session.updatedAt}\n`,
    )
  }
  return EXIT_OK
}

async function runSessionExport(args: readonly string[]): Promise<number> {
  let parsed: ReturnType<typeof parseArgs>
  try {
    parsed = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        home: { type: "string" },
        database: { type: "string" },
        format: { type: "string", default: "jsonl" },
        help: { type: "boolean", short: "h" },
      },
    })
  } catch (error) {
    throw new CliError(
      error instanceof Error
        ? error.message
        : "Invalid session export arguments.",
      EXIT_USAGE,
      "invalid_arguments",
      error,
    )
  }
  if (parsed.values.help) {
    process.stdout.write(`${SESSION_USAGE}\n`)
    return EXIT_OK
  }
  const sessionId = parsed.positionals[0]
  const format = parsed.values.format
  if (
    sessionId === undefined ||
    parsed.positionals.length > 1 ||
    (format !== "jsonl" && format !== "markdown")
  ) {
    throw new CliError(
      "Usage: yakitori session export <session-id> [--format jsonl|markdown] [--home <dir>] [--database <path>]",
      EXIT_USAGE,
      "invalid_arguments",
    )
  }
  takeOverStdout()
  const home = resolveCliHome(
    typeof parsed.values.home === "string" ? parsed.values.home : undefined,
  )
  const databasePath =
    typeof parsed.values.database === "string"
      ? parsed.values.database
      : defaultSessionDatabasePath(sessionStoreRootForHome(home))

  const lines = exportReadOnlySessionLines(
    databasePath,
    sessionId,
    format as ReadOnlyExportFormat,
  )
  if (lines === undefined) {
    throw new CliError(
      `Session ${sessionId} was not found.`,
      EXIT_FAILED,
      "session_not_found",
    )
  }
  for (const line of lines) {
    await writeRawStdout(`${line}\n`)
  }
  await flushRawStdout()
  return EXIT_OK
}
