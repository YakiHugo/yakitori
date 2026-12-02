import type { AcpProbeResult } from "../../../protocol/engine.ts"
import { initializeAcp } from "./initialize.ts"
import { type AcpStdioConnection, object } from "./stdio.ts"

export async function probeAcpConnection(
  connection: AcpStdioConnection,
): Promise<AcpProbeResult> {
  try {
    const { result } = await initializeAcp(connection)
    const info = result.agentInfo == null ? undefined : object(result.agentInfo)
    const agentInfo =
      info && typeof info.name === "string" && typeof info.version === "string"
        ? {
            name: info.name,
            version: info.version,
            ...(typeof info.title === "string" ? { title: info.title } : {}),
          }
        : undefined
    const authMethods = (
      Array.isArray(result.authMethods) ? result.authMethods : []
    ).map((item: unknown) => {
      const method = object(item)
      if (typeof method.id !== "string" || typeof method.name !== "string")
        throw new Error("Invalid ACP authentication method")
      return {
        id: method.id,
        name: method.name,
        ...(typeof method.description === "string"
          ? { description: method.description }
          : {}),
      }
    })
    await connection.close()
    return {
      ok: true,
      protocolVersion: 1,
      ...(agentInfo ? { agentInfo } : {}),
      authMethods,
      agentCapabilities: object(result.agentCapabilities ?? {}),
      stderr: connection.stderr,
    }
  } catch (error) {
    await connection.close()
    // A transport error carries its stderr in the message for ordinary session
    // readers. Settings has a separate stderr field and displays it once.
    const message = error instanceof Error ? error.message : String(error)
    const suffix = `\n${connection.stderr.trim()}`
    return {
      ok: false,
      error: message.endsWith(suffix)
        ? message.slice(0, -suffix.length)
        : message,
      stderr: connection.stderr,
    }
  }
}
