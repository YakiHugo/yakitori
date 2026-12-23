import type { ModelRequest } from "./models/model.ts"

export type NativeDeferredToolProtocol = "anthropic" | "openai" | "gemini"

export function nativeDeferredToolProtocol(
  request: Pick<ModelRequest, "tools" | "toolWireProtocol">,
): NativeDeferredToolProtocol | undefined {
  if (
    !request.tools.some((tool) => tool.kind === "tool_search") ||
    !request.tools.some((tool) => tool.deferLoading === true)
  ) {
    return undefined
  }
  if (request.toolWireProtocol === "anthropic_deferred") return "anthropic"
  if (request.toolWireProtocol === "gemini_deferred") return "gemini"
  if (request.toolWireProtocol === "openai_deferred") return "openai"
  return undefined
}
