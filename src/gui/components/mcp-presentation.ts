import type { RpcMethodResponses } from "../../protocol/rpc-methods.ts"
import type { Translate } from "../i18n/messages.ts"

type McpServer = RpcMethodResponses["mcp/status"]["servers"][number]

const stateLabels = {
  ready: "Connected",
  stopped: "Stopped",
  failed: "Connection failed",
  idle: "No active instance",
  connecting: "Connecting…",
} as const

export function mcpStatusLabel(server: McpServer, t: Translate) {
  if (!server.enabled) return t("Disabled")
  return server.needsLogin
    ? t("Sign-in required")
    : t(stateLabels[server.state])
}

export function mcpToolCount(
  count: number,
  t: Translate,
  estimatedTokens?: number,
) {
  const base = count === 1 ? t("1 tool") : t("{0} tools", count)
  if (!estimatedTokens || count === 0) return base
  return t("{0} (~{1} tokens)", base, estimatedTokens.toLocaleString("en-US"))
}
