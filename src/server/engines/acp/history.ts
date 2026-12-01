import { isAbsolute } from "node:path"
import type { EngineHistoryPage } from "../engine.ts"
import { type AcpStdioConnection, object } from "./stdio.ts"

// Discovery owns a short-lived child. A wedged page request must eventually
// release its process even when the browser closes the history picker.
const catalogRequestSafetyTimeoutMs = 30_000

export async function readAcpHistoryPage(
  connection: AcpStdioConnection,
  input: Readonly<{ cwd?: string; cursor?: string }>,
  historyAccess: EngineHistoryPage["historyAccess"],
): Promise<EngineHistoryPage> {
  const deadline = setTimeout(
    () => void connection.close(new Error("ACP session/list timed out")),
    catalogRequestSafetyTimeoutMs,
  )
  const result = object(
    await connection
      .request("session/list", input)
      .finally(() => clearTimeout(deadline)),
  )
  if (!Array.isArray(result.sessions))
    throw new Error("ACP session/list returned no sessions array")
  const cursor = result.nextCursor
  if (cursor != null && (typeof cursor !== "string" || cursor === input.cursor))
    throw new Error("ACP session/list returned an invalid continuation cursor")
  const sessions = result.sessions.map((value: unknown) => {
    const { sessionId, cwd, title, updatedAt } = object(value)
    if (
      typeof sessionId !== "string" ||
      !sessionId.trim() ||
      typeof cwd !== "string" ||
      !isAbsolute(cwd)
    )
      throw new Error(
        "ACP history entry requires a session ID and absolute cwd",
      )
    if (title != null && typeof title !== "string")
      throw new Error("ACP history entry has an invalid title")
    if (
      updatedAt != null &&
      (typeof updatedAt !== "string" || !Number.isFinite(Date.parse(updatedAt)))
    )
      throw new Error("ACP history entry has an invalid updatedAt timestamp")
    return {
      engineSessionId: sessionId,
      cwd,
      ...(title == null ? {} : { title }),
      ...(updatedAt == null ? {} : { updatedAt }),
    }
  })
  return {
    sessions,
    historyAccess,
    ...(cursor == null ? {} : { nextCursor: cursor }),
  }
}
