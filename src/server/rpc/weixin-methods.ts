import type { WeixinCapabilityMode } from "../../protocol/weixin.ts"
import { ConfigurationError } from "../config-errors.ts"
import type { WeixinService } from "../weixin/weixin-service.ts"
import type { RpcMethodDefinition } from "./method-types.ts"

export const weixinMethods: readonly RpcMethodDefinition[] = [
  {
    method: "weixin/read",
    scope: () => ({ kind: "globalSharedRead", name: "config" }),
    async invoke(_params, context) {
      return { result: requireService(context.weixin).readState() }
    },
  },
  {
    method: "weixin/loginStart",
    scope: () => ({ kind: "global", name: "config" }),
    async invoke(params, context) {
      const record = requireRecord(params)
      const verifyPin =
        record.verifyPin === undefined
          ? undefined
          : requireBoolean(record.verifyPin, "verifyPin")
      return {
        result: await requireService(context.weixin).loginStart(
          verifyPin === undefined ? {} : { verifyPin },
        ),
      }
    },
  },
  {
    method: "weixin/loginSubmitPin",
    scope: () => undefined,
    async invoke(params, context) {
      const record = requireRecord(params)
      return {
        result: requireService(context.weixin).loginSubmitPin(
          requireText(record.attemptId, "attemptId"),
          requireText(record.pin, "pin"),
        ),
      }
    },
  },
  {
    method: "weixin/loginCancel",
    scope: () => undefined,
    async invoke(params, context) {
      const record = requireRecord(params)
      return {
        result: requireService(context.weixin).loginCancel(
          requireText(record.attemptId, "attemptId"),
        ),
      }
    },
  },
  {
    method: "weixin/updateSettings",
    scope: () => ({ kind: "global", name: "config" }),
    async invoke(params, context) {
      const record = requireRecord(params)
      const enabled =
        record.enabled === undefined
          ? undefined
          : requireBoolean(record.enabled, "enabled")
      const capabilityMode =
        record.capabilityMode === undefined
          ? undefined
          : requireCapabilityMode(record.capabilityMode)
      return {
        result: await requireService(context.weixin).updateSettings({
          ...(enabled === undefined ? {} : { enabled }),
          ...(capabilityMode === undefined ? {} : { capabilityMode }),
          ...(capabilityMode === "super_agent" ||
          capabilityMode === "automation"
            ? {
                expectedAccountId: requireText(
                  record.expectedAccountId,
                  "expectedAccountId",
                ),
                expectedOwnerUserId: requireText(
                  record.expectedOwnerUserId,
                  "expectedOwnerUserId",
                ),
              }
            : {}),
        }),
      }
    },
  },
  {
    method: "weixin/disconnect",
    scope: () => ({ kind: "global", name: "config" }),
    async invoke(_params, context) {
      return { result: await requireService(context.weixin).disconnect() }
    },
  },
]

function requireService(service: WeixinService | undefined): WeixinService {
  if (!service) {
    throw new ConfigurationError("WeChat channel is unavailable.")
  }
  return service
}

function requireRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ConfigurationError("WeChat parameters must be an object.")
  }
  return value as Record<string, unknown>
}

function requireText(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new ConfigurationError(`WeChat ${name} is required.`)
  }
  return value
}

function requireBoolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") {
    throw new ConfigurationError(`WeChat ${name} must be a boolean.`)
  }
  return value
}

function requireCapabilityMode(value: unknown): WeixinCapabilityMode {
  if (
    value === "chat_only" ||
    value === "read_only" ||
    value === "automation" ||
    value === "super_agent"
  )
    return value
  throw new ConfigurationError(
    'WeChat capabilityMode must be "chat_only", "read_only", "automation" or "super_agent".',
  )
}
