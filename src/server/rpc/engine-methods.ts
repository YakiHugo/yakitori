import type { EngineRpcParams } from "../../protocol/engine.ts"
import { isDeleteScope } from "../../protocol/session-delete.ts"
import { inputContentText, isInputContent } from "../../protocol/user-input.ts"
import { type EngineRegistry, EngineRegistryError } from "../engine-registry.ts"
import { parseAcpEngineSettings } from "../engine-configuration.ts"
import { ConfigurationError } from "../config-errors.ts"
import { AcpRpcError } from "../engines/acp/stdio.ts"
import { EnginePackageError } from "../engines/acp-registry.ts"
import {
  EngineConfigUnavailableError,
  EngineSessionStateError,
} from "../engines/engine.ts"
import { ApiErrorCode } from "../../protocol/application.ts"
import { isJsonObject } from "../../protocol/json.ts"
import type { EngineConfigChoice } from "../../protocol/engine.ts"
import { INVALID_PARAMS, METHOD_NOT_FOUND } from "./messages.ts"
import {
  type RpcMethodContext,
  type RpcMethodDefinition,
  RpcMethodError,
} from "./method-types.ts"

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

function configParams(value: unknown): {
  config?: readonly EngineConfigChoice[]
} {
  if (value === undefined) return {}
  if (!Array.isArray(value))
    throw new EngineRegistryError("config must be an array.")
  return {
    config: value.map((choice) => {
      if (
        !isJsonObject(choice) ||
        (choice.explicit !== undefined && typeof choice.explicit !== "boolean")
      )
        throw new EngineRegistryError("Invalid engine configuration choice.")
      return {
        configId: string(choice, "configId"),
        value: string(choice, "value"),
        ...(choice.explicit === undefined ? {} : { explicit: choice.explicit }),
      }
    }),
  }
}

function prompt(params: Record<string, unknown>) {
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
  return { text: params.text, ...(content === undefined ? {} : { content }) }
}

function entry(
  method: keyof EngineRpcParams,
  invoke: (
    registry: EngineRegistry,
    params: Record<string, unknown>,
    context: RpcMethodContext,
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
            context,
          ),
        }
      } catch (error) {
        if (error instanceof EngineConfigUnavailableError)
          throw new RpcMethodError(INVALID_PARAMS, error.message, {
            code: ApiErrorCode.EngineConfigUnavailable,
            configId: error.configId,
            value: error.value,
          })
        if (
          (error instanceof AcpRpcError && error.code === -32000) ||
          error instanceof EnginePackageError ||
          error instanceof EngineRegistryError ||
          error instanceof EngineSessionStateError ||
          error instanceof ConfigurationError
        )
          throw new RpcMethodError(INVALID_PARAMS, error.message)
        throw error
      }
    },
  }
}

export const engineMethods: readonly RpcMethodDefinition[] = [
  entry("engineHistory/list", (registry, params) => {
    const cursor = params.cursor
    if (cursor !== undefined && typeof cursor !== "string")
      throw new EngineRegistryError("cursor must be a string.")
    if (params.refresh !== undefined && typeof params.refresh !== "boolean")
      throw new EngineRegistryError("refresh must be a boolean.")
    return registry.listHistory(
      string(params, "engineId"),
      cursor,
      params.refresh,
    )
  }),
  entry("engineHistory/open", (registry, params) =>
    registry.openHistory(
      string(params, "engineId"),
      string(params, "historyId"),
    ),
  ),
  entry("engine/list", (registry) => ({ engines: registry.engines() })),
  entry("engine/registry", (registry) => registry.registry()),
  entry("engine/install", (registry, params) => {
    const installedVersion = optional(params, "installedVersion")
    return registry.managePackage({
      action: "install",
      templateId: string(params, "templateId"),
      version: string(params, "version"),
      ...(installedVersion && { installedVersion }),
    })
  }),
  entry("engine/uninstall", (registry, params) =>
    registry.managePackage({
      action: "uninstall",
      templateId: string(params, "templateId"),
      version: string(params, "version"),
    }),
  ),
  entry("engine/discover", (registry, params) => {
    if (params.refresh !== undefined && typeof params.refresh !== "boolean")
      throw new EngineRegistryError("refresh must be a boolean.")
    return registry.discover(params.refresh)
  }),
  entry("engine/probe", (registry, params) =>
    registry.probe(
      parseAcpEngineSettings(string(params, "id"), params.configuration),
    ),
  ),
  entry("engineLogin/start", (registry, params, context) => {
    const id = string(params, "engineId")
    const flow = registry.startLogin(
      id,
      string(params, "loginId"),
      context.connectionId,
    )
    context.engineSubscriptions.set(`login:${id}`, () => {
      void flow.cancel()
    })
    return flow.state
  }),
  entry(
    "engineLogin/read",
    (registry, params, context) =>
      registry.login(
        string(params, "engineId"),
        string(params, "loginId"),
        context.connectionId,
      ).state,
  ),
  entry("engineLogin/submit", (registry, params, context) =>
    registry
      .login(
        string(params, "engineId"),
        string(params, "loginId"),
        context.connectionId,
      )
      .submit(string(params, "code")),
  ),
  entry("engineLogin/cancel", async (registry, params, context) => {
    const id = string(params, "engineId")
    const flow = registry.login(
      id,
      string(params, "loginId"),
      context.connectionId,
    )
    await flow.cancel()
    return {}
  }),
  entry("engine/refreshCatalog", (registry, params) => {
    if (params.force !== undefined && typeof params.force !== "boolean")
      throw new EngineRegistryError("force must be a boolean.")
    return registry.refreshCatalog(string(params, "engineId"), params.force)
  }),
  entry("engine/usage", (registry, params) => {
    if (params.refresh !== undefined && typeof params.refresh !== "boolean")
      throw new EngineRegistryError("refresh must be a boolean.")
    return registry.readUsage(string(params, "engineId"), params.refresh)
  }),
  entry("engineSession/delete", (registry, params) => {
    if (params.scope !== undefined && !isDeleteScope(params.scope))
      throw new EngineRegistryError("Invalid delete scope.")
    return registry.delete(string(params, "sessionId"), params.scope)
  }),
  entry("engineSession/list", (registry) => ({ sessions: registry.list() })),
  entry("engineSession/fork", (registry, params) => {
    const throughSeq = params.throughSeq
    if (
      typeof throughSeq !== "number" ||
      !Number.isSafeInteger(throughSeq) ||
      throughSeq <= 0
    )
      throw new EngineRegistryError("Invalid history boundary.")
    return registry.fork({
      parentSessionId: string(params, "parentSessionId"),
      requestId: string(params, "requestId"),
      throughSeq,
    })
  }),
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
      ...configParams(params.config),
    })
  }),
  entry("engineSession/listSideChats", (registry, params) => ({
    sessions: registry.listSideChats(string(params, "parentSessionId")),
  })),
  entry("engineSession/promote", (registry, params) =>
    registry.promote(string(params, "sessionId")),
  ),
  entry("engineSession/create", async (registry, params) => {
    const cwd = optional(params, "cwd")
    const requestId = optional(params, "requestId")
    const title = optional(params, "title")
    const projectId = optional(params, "projectId")
    return registry.create({
      engineId: string(params, "engineId"),
      ...configParams(params.config),
      ...(requestId === undefined ? {} : { requestId }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(title === undefined ? {} : { title }),
      ...(projectId === undefined ? {} : { projectId }),
    })
  }),
  entry("engineSession/changes", (registry, params) => {
    const after = params.afterSeq
    if (typeof after !== "number" || !Number.isSafeInteger(after) || after < 0)
      throw new EngineRegistryError("Invalid external change cursor")
    return registry.changes(string(params, "sessionId"), after)
  }),
  entry("engineSession/subscribe", (registry, params, context) => {
    const id = string(params, "sessionId")
    const stream = registry.subscribe(id, (change) =>
      context.notify("engineSession/event", change),
    )
    context.engineSubscriptions.get(id)?.()
    context.engineSubscriptions.set(id, stream.close)
    return { cursor: stream.cursor }
  }),
  entry("engineSession/unsubscribe", (_registry, params, context) => {
    const id = string(params, "sessionId")
    context.engineSubscriptions.get(id)?.()
    context.engineSubscriptions.delete(id)
    return {}
  }),
  entry("engineSession/read", (registry, params) =>
    registry.read(string(params, "sessionId")),
  ),
  entry("engineSession/warm", (registry, params) =>
    registry.warm(string(params, "sessionId")),
  ),
  entry("engineSession/send", (registry, params) => {
    const mode = params.mode
    const creationRequestId = optional(params, "creationRequestId")
    if (mode !== undefined && mode !== "auto" && mode !== "queue")
      throw new EngineRegistryError("Invalid engine input mode.")
    return registry.send({
      sessionId: string(params, "sessionId"),
      requestId: string(params, "requestId"),
      ...(creationRequestId === undefined ? {} : { creationRequestId }),
      ...prompt(params),
      ...(mode === undefined ? {} : { mode }),
    })
  }),
  entry("engineSession/queue", (registry, params) => {
    const sessionId = string(params, "sessionId")
    switch (params.action) {
      case "update":
        return registry.queue({
          sessionId,
          action: "update",
          queueId: string(params, "queueId"),
          ...prompt(params),
        })
      case "cancel":
      case "start":
        return registry.queue({
          sessionId,
          action: params.action,
          queueId: string(params, "queueId"),
        })
      case "reorder":
        if (
          !Array.isArray(params.queueIds) ||
          params.queueIds.some((id) => typeof id !== "string" || !id.trim())
        )
          throw new EngineRegistryError("Invalid engine queue order.")
        return registry.queue({
          sessionId,
          action: "reorder",
          queueIds: params.queueIds,
        })
      default:
        throw new EngineRegistryError("Invalid engine queue action.")
    }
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
  entry("engineSession/acknowledgeRequest", (registry, params) =>
    registry.acknowledgeRequest({
      sessionId: string(params, "sessionId"),
      requestId: string(params, "requestId"),
    }),
  ),
]
