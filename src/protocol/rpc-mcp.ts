import type { McpServerSummary, McpToolSummary } from "./connections.ts"

type Scope = Readonly<{ sessionId?: string; projectId?: string; root?: string }>
type ServerParams = Scope & Readonly<{ name: string }>

export type McpRpcParams = {
  "mcp/status": Scope
  "mcp/discover": ServerParams
  "mcp/login": ServerParams & Readonly<{ expectedUrl?: string }>
  "mcp/logout": ServerParams
  "mcp/reconnect": Readonly<{ name: string; sessionId: string }>
  "mcp/check": ServerParams
}

export type McpRpcResponses = {
  "mcp/status": { servers: readonly McpServerSummary[] }
  "mcp/discover": { tools: readonly McpToolSummary[] }
  "mcp/login": { authorizationUrl: string }
  "mcp/logout": Record<string, never>
  "mcp/reconnect": Record<string, never>
  "mcp/check": Record<string, never>
}
