import type { EngineCapabilities } from "../engine.ts"
import { type AcpStdioConnection, object } from "./stdio.ts"

export async function initializeAcp(
  connection: AcpStdioConnection,
  timeoutMs = 15_000,
  elicitation = false,
): Promise<{
  result: Record<string, unknown>
  capabilities: EngineCapabilities
  supportsSessionClose: boolean
}> {
  const timeout = setTimeout(
    () => void connection.close(new Error("ACP initialization timed out")),
    timeoutMs,
  )
  try {
    const result = object(
      await connection.request("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "yakitori", version: "0.0.0" },
        // The agent owns its execution environment. This client supplies no file or terminal callbacks.
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          ...(elicitation ? { elicitation: { form: {}, url: {} } } : {}),
        },
      }),
    )
    if (result.protocolVersion !== 1)
      throw new Error("External agent does not support ACP v1")
    const agent = object(result.agentCapabilities ?? {})
    const sessions = object(agent.sessionCapabilities ?? {})
    const prompt = object(agent.promptCapabilities ?? {})
    const meta = result._meta
    const steering =
      meta !== null && typeof meta === "object" && "steering" in meta
        ? meta.steering
        : undefined
    return {
      result,
      supportsSessionClose:
        sessions.close !== null &&
        typeof sessions.close === "object" &&
        !Array.isArray(sessions.close),
      capabilities: {
        load: agent.loadSession === true,
        resume: sessions.resume != null,
        list: sessions.list != null,
        fork:
          sessions.fork !== null &&
          typeof sessions.fork === "object" &&
          !Array.isArray(sessions.fork),
        steer: false,
        queue: false,
        subagents: false,
        ...(steering !== null &&
        typeof steering === "object" &&
        "supported" in steering &&
        steering.supported === true
          ? { steeringAdvertised: true }
          : {}),
        ...(prompt.image === true || prompt.embeddedContext === true
          ? {
              prompt: {
                ...(prompt.image === true ? { image: true } : {}),
                ...(prompt.embeddedContext === true
                  ? { embeddedContext: true }
                  : {}),
              },
            }
          : {}),
      },
    }
  } finally {
    clearTimeout(timeout)
  }
}
