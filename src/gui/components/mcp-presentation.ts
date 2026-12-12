import type { RpcMethodResponses } from "../../protocol/rpc-methods.ts"
import type { Translate } from "../i18n/messages.ts"

type McpServer = RpcMethodResponses["mcp/status"]["servers"][number]

const stateLabels = {
  ready: "Connected",
  stopped: "Stopped",
  failed: "Connection failed",
  unconnected: "Not connected",
  connecting: "Connecting…",
} as const

export function mcpStatusLabel(server: McpServer, t: Translate) {
  return t(server.enabled ? stateLabels[server.state] : "Disabled")
}

export function mcpToolCount(count: number, t: Translate) {
  return count === 1 ? t("1 tool") : t("{0} tools", count)
}
