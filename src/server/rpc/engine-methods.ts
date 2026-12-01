import { realpath, stat } from "node:fs/promises"
import type { EngineRpcParams } from "../../protocol/engine.ts"
import { inputContentText, isInputContent } from "../../protocol/user-input.ts"
import { type EngineRegistry, EngineRegistryError } from "../engine-registry.ts"
import { EngineSessionStateError } from "../engines/engine.ts"
import { INVALID_PARAMS, METHOD_NOT_FOUND } from "./messages.ts"
import { type RpcMethodDefinition, RpcMethodError } from "./method-types.ts"

function string(params: Record<string, unknown>, key: string): string {
  const value = params[key]
  if (typeof value !== "string" || !value.trim())
    throw new EngineRegistryError(`${key} must be a nonempty string.`)
  return value
}

function optional(
  params: Record<string, unknown>,
  key: string,
): string | undefined {
  return params[key] === undefined ? undefined : string(params, key)
}

function entry(
  method: keyof EngineRpcParams,
  invoke: (
    registry: EngineRegistry,
    params: Record<string, unknown>,
  ) => unknown,
): RpcMethodDefinition {
  return {
    method,
    shutdownContinuation:
      method === "engineSession/cancel" ||
      method === "engineSession/respondPermission",
    // A pending prompt must not serialize away the cancel/permission response
    // needed to release it. The durable service owns admission idempotency.
    scope: () => undefined,
    async invoke(params, context) {
      if (!context.engines)
        throw new RpcMethodError(
          METHOD_NOT_FOUND,
          "External engines are unavailable.",
        )
      try {
        if (
          typeof params !== "object" ||
          params === null ||
          Array.isArray(params)
        )
          throw new EngineRegistryError("Expected engine parameters.")
        return {
          result: await invoke(
            context.engines,
            params as Record<string, unknown>,
          ),
        }
      } catch (error) {
        if (
          error instanceof EngineRegistryError ||
          error instanceof EngineSessionStateError
        )
          throw new RpcMethodError(INVALID_PARAMS, error.message)
        throw error
      }
    },
  }
}

export const engineMethods: readonly RpcMethodDefinition[] = [
  entry("engine/list", (registry) => ({ engines: registry.engines() })),
  entry("engine/inspect", (registry, params) =>
    registry.inspect(string(params, "engineId")),
  ),
  entry("engineSession/list", (registry) => ({ sessions: registry.list() })),
  entry("engineSession/createSideChat", (registry, params) => {
    const throughSeq = params.throughSeq
    if (
      throughSeq !== undefined &&
      (typeof throughSeq !== "number" ||
        !Number.isSafeInteger(throughSeq) ||
        throughSeq < 0)
    )
      throw new EngineRegistryError("Invalid side chat history boundary.")
    return registry.createSideChat({
      parentSessionId: string(params, "parentSessionId"),
      requestId: string(params, "requestId"),
      ...(throughSeq === undefined ? {} : { throughSeq }),
    })
  }),
  entry("engineSession/listSideChats", (registry, params) => ({
    sessions: registry.listSideChats(string(params, "parentSessionId")),
  })),
  entry("engineSession/promote", (registry, params) =>
    registry.promote(string(params, "sessionId")),
  ),
  entry("engineSession/delete", (registry, params) =>
    registry.delete(string(params, "sessionId")),
  ),
  entry("engineSession/search", (registry, params) => {
    const term = string(params, "term").trim()
    const offset = params.offset ?? 0
    if (
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0
    )
      throw new EngineRegistryError("Invalid search offset.")
    return registry.search(term, offset)
  }),
  entry("engineSession/create", async (registry, params) => {
    const cwd = optional(params, "cwd")
    let resolved: string | undefined
    if (cwd !== undefined) {
      try {
        resolved = await realpath(cwd)
        if (!(await stat(resolved)).isDirectory())
          throw new EngineRegistryError(
            "Working directory must be a directory.",
          )
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code === "ENOENT" ||
          (error as NodeJS.ErrnoException).code === "ENOTDIR"
        )
          throw new EngineRegistryError("Working directory does not exist.")
        throw error
      }
    }
    const requestId = optional(params, "requestId")
    const title = optional(params, "title")
    const projectId = optional(params, "projectId")
    return registry.create({
      engineId: string(params, "engineId"),
      ...(requestId ? { requestId } : {}),
      ...(resolved === undefined ? {} : { cwd: resolved }),
      ...(title === undefined ? {} : { title }),
      ...(projectId === undefined ? {} : { projectId }),
    })
  }),
  entry("engineSession/read", (registry, params) =>
    registry.read(string(params, "sessionId")),
  ),
  entry("engineSession/send", (registry, params) => {
    const content = params.content
    if (content !== undefined && !isInputContent(content))
      throw new EngineRegistryError("Invalid engine prompt content.")
    if (
      typeof params.text !== "string" ||
      (content !== undefined && inputContentText(content) !== params.text) ||
      (params.text.trim().length === 0 &&
        !content?.attachments.length &&
        !content?.references?.length)
    )
      throw new EngineRegistryError("Invalid engine prompt text.")
    return registry.send({
      sessionId: string(params, "sessionId"),
      requestId: string(params, "requestId"),
      text: params.text,
      ...(content === undefined ? {} : { content }),
    })
  }),
  entry("engineSession/cancel", (registry, params) =>
    registry.cancel({
      sessionId: string(params, "sessionId"),
      turnId: string(params, "turnId"),
    }),
  ),
  entry("engineSession/configure", (registry, params) =>
    registry.configure({
      sessionId: string(params, "sessionId"),
      configId: string(params, "configId"),
      value: string(params, "value"),
    }),
  ),
  entry("engineSession/respondPermission", (registry, params) => {
    const turnId = optional(params, "turnId")
    return registry.respondPermission({
      sessionId: string(params, "sessionId"),
      requestId: string(params, "requestId"),
      optionId: string(params, "optionId"),
      ...(turnId === undefined ? {} : { turnId }),
    })
  }),
]
