export type {
  McpRpcParams,
  McpRpcResponses,
} from "../../protocol/rpc-mcp.ts"

import { McpServiceError } from "../mcp-service.ts"
import { INTERNAL_ERROR, INVALID_PARAMS } from "./messages.ts"
import { type RpcMethodDefinition, RpcMethodError } from "./method-types.ts"

export const mcpMethods: readonly RpcMethodDefinition[] = (
  [
    "mcp/status",
    "mcp/login",
    "mcp/logout",
    "mcp/reconnect",
    "mcp/check",
    "mcp/discover",
  ] as const
).map((method) => ({
  method,
  scope: () => undefined,
  async invoke(params, context) {
    if (typeof params !== "object" || params === null || Array.isArray(params))
      throw new RpcMethodError(INVALID_PARAMS, "Expected an object.")
    const sessionId = "sessionId" in params ? params.sessionId : undefined
    if (
      sessionId !== undefined &&
      (typeof sessionId !== "string" || sessionId === "")
    )
      throw new RpcMethodError(INVALID_PARAMS, "Invalid sessionId.")
    let root: string | undefined
    if ("projectId" in params || "root" in params) {
      if (
        sessionId !== undefined ||
        !("projectId" in params) ||
        typeof params.projectId !== "string" ||
        !("root" in params) ||
        typeof params.root !== "string" ||
        !(
          await context.projectStore?.readProject(params.projectId)
        )?.roots.includes(params.root)
      )
        throw new RpcMethodError(INVALID_PARAMS, "Invalid MCP project root.")
      root = params.root
    }
    const service = context.mcp
    if (!service)
      throw new RpcMethodError(
        INTERNAL_ERROR,
        "MCP configuration is unavailable.",
      )
    try {
      if (method === "mcp/status")
        return { result: await service.status(sessionId, root) }
      if (
        !("name" in params) ||
        typeof params.name !== "string" ||
        params.name.trim() === ""
      )
        throw new RpcMethodError(INVALID_PARAMS, "A server name is required.")
      if (method === "mcp/discover")
        return { result: await service.discover(params.name, sessionId, root) }
      if (method === "mcp/check")
        return { result: await service.check(params.name, sessionId, root) }
      if (method === "mcp/login") {
        const expectedUrl =
          "expectedUrl" in params ? params.expectedUrl : undefined
        if (expectedUrl !== undefined && typeof expectedUrl !== "string")
          throw new RpcMethodError(INVALID_PARAMS, "Invalid MCP server URL.")
        return {
          result: await service.login(
            params.name,
            sessionId,
            root,
            expectedUrl,
          ),
        }
      }
      if (method === "mcp/logout")
        return { result: await service.logout(params.name, sessionId, root) }
      if (!sessionId)
        throw new RpcMethodError(
          INVALID_PARAMS,
          "Reconnect requires a session.",
        )
      return { result: await service.reconnect(params.name, sessionId) }
    } catch (error) {
      if (error instanceof McpServiceError)
        throw new RpcMethodError(INVALID_PARAMS, error.message)
      throw error
    }
  },
}))
