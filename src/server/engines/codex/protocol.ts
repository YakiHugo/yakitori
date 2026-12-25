import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import type { AcpConfigControl } from "../../../protocol/acp-config.ts"
import { EngineSessionStateError } from "../engine.ts"
import type { EngineStdioConnection } from "../stdio.ts"

type Row = Record<string, unknown>

export function record(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new EngineSessionStateError("Invalid Codex App Server response.")
  return value as Row
}

export function identifier(value: unknown): string {
  if (typeof value !== "string" || !value.trim())
    throw new EngineSessionStateError("Missing Codex identifier.")
  return value
}

export function rows(value: unknown): Row[] {
  if (!Array.isArray(value))
    throw new EngineSessionStateError("Invalid Codex list.")
  return value.map(record)
}

// Use the same local RPC acknowledgement budget as ACP initialization.
// turn/start acknowledges dispatch only. Generation has no such deadline.
export async function request(
  connection: EngineStdioConnection,
  method: string,
  params: Row,
) {
  return record(await connection.request(method, params, 15_000))
}

export async function initializeCodex(connection: EngineStdioConnection) {
  const info = await request(connection, "initialize", {
    clientInfo: { name: "yakitori", version: "0.0.0" },
  })
  const version = identifier(info.userAgent).split(" ")[0]?.split("/")[1]
  if (!version || typeof info.codexHome !== "string")
    throw new EngineSessionStateError("Expected Codex App Server.")
  connection.notify("initialized", undefined)
  return version
}

export function nextCursor(page: Row) {
  return page.nextCursor == null ? undefined : identifier(page.nextCursor)
}

export async function probeCodexConnection(connection: EngineStdioConnection) {
  try {
    const version = await initializeCodex(connection)
    await connection.close()
    return {
      ok: true,
      protocol: "codex-app-server",
      agentInfo: { name: "Codex App Server", version },
      stderr: connection.stderr,
    } as const
  } catch (error) {
    // A failed write may arrive before the CLI's final stderr. Wait for
    // the probe to close and report its diagnostics once, as ACP does.
    await connection.close()
    const message = error instanceof Error ? error.message : String(error)
    const suffix = `\n${connection.stderr.trim()}`
    return {
      ok: false,
      error: message.endsWith(suffix)
        ? message.slice(0, -suffix.length)
        : message,
      stderr: connection.stderr,
    } as const
  }
}

async function list(
  connection: EngineStdioConnection,
  method: string,
  params: Row,
) {
  const data: Row[] = []
  const seen = new Set<string>()
  let cursor: string | undefined
  do {
    const page = await request(connection, method, { ...params, cursor })
    data.push(...rows(page.data))
    cursor = nextCursor(page)
    if (cursor && seen.has(cursor))
      throw new EngineSessionStateError(
        "Codex returned a repeated page cursor.",
      )
    if (cursor) seen.add(cursor)
  } while (cursor)
  return data
}

export async function models(
  connection: EngineStdioConnection,
): Promise<AcpConfigControl[]> {
  const data = await list(connection, "model/list", {})
  const options = data
    .filter((row) => !row.hidden)
    .map((row) => ({
      value: identifier(row.model),
      label:
        typeof row.displayName === "string"
          ? row.displayName
          : identifier(row.model),
    }))
  const value =
    data.find((row) => row.isDefault && !row.hidden)?.model ?? options[0]?.value
  return typeof value === "string"
    ? [
        {
          kind: "model",
          id: "model",
          label: "Model",
          category: "model",
          options,
          value,
        },
      ]
    : []
}

// The journal stores the session-scoped, reproducible handle. Only this
// adapter can resolve it, by matching a fresh read of the parent's turns.
export function turnHandle(appSessionId: string, nativeId: string) {
  return `turn_${createHash("sha256")
    .update(JSON.stringify([appSessionId, nativeId]))
    .digest("hex")}`
}

export async function turns(
  connection: EngineStdioConnection,
  threadId: string,
) {
  const data = await list(connection, "thread/turns/list", {
    threadId,
    sortDirection: "asc",
    itemsView: "full",
  })
  const seen = new Set<string>()
  return data.map((turn) => {
    const id = identifier(turn.id)
    if (
      seen.has(id) ||
      turn.itemsView !== "full" ||
      !["completed", "failed", "interrupted"].includes(String(turn.status))
    )
      throw new EngineSessionStateError("Incomplete or active Codex history.")
    seen.add(id)
    return { id, status: turn.status, items: rows(turn.items) }
  })
}

export type CodexHistory = Awaited<ReturnType<typeof turns>>

export async function forkPrefix(
  connection: EngineStdioConnection,
  parent: { engineSessionId: string; appSessionId: string },
  throughTurnId: string,
) {
  const history = await turns(connection, parent.engineSessionId)
  const index = history.findIndex(
    (turn) => turnHandle(parent.appSessionId, turn.id) === throughTurnId,
  )
  const boundary = history[index]
  if (boundary?.status !== "completed")
    throw new EngineSessionStateError(
      "The selected Codex turn is no longer available.",
    )
  return { lastTurnId: boundary.id, prefix: history.slice(0, index + 1) }
}

export function verifyFork(prefix: CodexHistory, actual: CodexHistory) {
  if (!isDeepStrictEqual(prefix, actual))
    throw new EngineSessionStateError(
      "Codex did not preserve the requested history boundary. Check your Codex CLI version.",
    )
}
