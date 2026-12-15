import type { EngineCapabilities } from "../engine.ts"
import { type AcpStdioConnection, object } from "./stdio.ts"
import { isJsonObject } from "../../../protocol/json.ts"

export async function initializeAcp(
  connection: AcpStdioConnection,
  timeoutMs = 15_000,
  elicitation = false,
): Promise<{
  result: Record<string, unknown>
  capabilities: EngineCapabilities
  supportsSessionClose: boolean
  supportsSessionDelete: boolean
  supportsHttpMcp: boolean
  agentInfo?: Readonly<{ name?: string; version?: string }>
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
    const mcp = object(agent.mcpCapabilities ?? agent.mcp_capabilities ?? {})
    const meta = result._meta
    const steering =
      meta !== null && typeof meta === "object" && "steering" in meta
        ? meta.steering
        : undefined
    const agentInfo = isJsonObject(result.agentInfo) ? result.agentInfo : {}
    const steeringAdvertised =
      isJsonObject(steering) && steering.supported === true
    const version =
      typeof agentInfo.version === "string"
        ? /^v?(\d+)\.(\d+)\.(\d+)(-[\w.-]+)?(?:\+[\w.-]+)?$/.exec(
            agentInfo.version,
          )
        : undefined
    const antigravitySteering =
      agentInfo.name === "Antigravity ACP Server" &&
      !!version &&
      (Number(version[1]) > 1 ||
        (Number(version[1]) === 1 &&
          (Number(version[2]) > 5 ||
            (Number(version[2]) === 5 &&
              (Number(version[3]) > 0 || !version[4])))))
    return {
      result,
      ...(isJsonObject(result.agentInfo)
        ? {
            agentInfo: {
              ...(typeof result.agentInfo.name === "string"
                ? { name: result.agentInfo.name }
                : {}),
              ...(typeof result.agentInfo.version === "string"
                ? { version: result.agentInfo.version }
                : {}),
            },
          }
        : {}),
      supportsSessionDelete: isJsonObject(sessions.delete),
      supportsHttpMcp: mcp.http === true,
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
        steer: steeringAdvertised || antigravitySteering,
        queue: false,
        subagents: false,
        ...(steeringAdvertised ? { steeringAdvertised: true } : {}),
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
