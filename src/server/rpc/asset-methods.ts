import type { AssetResource } from "../../protocol/asset-access.ts"
import { AssetAccessError } from "../asset-access.ts"
import { ApiErrorCode } from "../protocol.ts"
import { INTERNAL_ERROR, INVALID_PARAMS } from "./messages.ts"
import {
  invalidParams,
  isRecord,
  type RpcMethodDefinition,
  RpcMethodError,
  requireParamsRecord,
} from "./method-types.ts"

function parseResource(value: unknown): AssetResource {
  if (!isRecord(value) || typeof value.kind !== "string") {
    throw invalidParams("resource must be an object with a kind.")
  }
  if (
    value.kind === "workspace-image" ||
    value.kind === "workspace-media" ||
    value.kind === "workspace-pdf"
  ) {
    if (typeof value.cwd !== "string" || typeof value.path !== "string") {
      throw invalidParams(`${value.kind} requires string cwd and path.`)
    }
    return { kind: value.kind, cwd: value.cwd, path: value.path }
  }
  if (value.kind === "conversation-image") {
    if (typeof value.path !== "string") {
      throw invalidParams("conversation-image requires string path.")
    }
    if (value.cwd !== undefined && typeof value.cwd !== "string") {
      throw invalidParams("conversation-image cwd must be a string.")
    }
    if (value.sessionId !== undefined && typeof value.sessionId !== "string") {
      throw invalidParams("conversation-image sessionId must be a string.")
    }
    return {
      kind: "conversation-image",
      path: value.path,
      ...(value.cwd === undefined ? {} : { cwd: value.cwd }),
      ...(value.sessionId === undefined ? {} : { sessionId: value.sessionId }),
    }
  }
  throw invalidParams(`Unsupported asset resource kind: ${value.kind}`)
}

export const assetRpcMethods: readonly RpcMethodDefinition[] = [
  {
    method: "assets/createUrl",
    scope: () => undefined,
    async invoke(params, context) {
      if (context.assetAccess === undefined) {
        throw new RpcMethodError(
          INTERNAL_ERROR,
          "Asset access service is unavailable.",
          { code: ApiErrorCode.InternalError },
        )
      }
      const record = requireParamsRecord(params, "assets/createUrl")
      const resource = parseResource(record.resource)
      try {
        return { result: await context.assetAccess.createUrl(resource) }
      } catch (error) {
        if (error instanceof AssetAccessError) {
          throw new RpcMethodError(
            error.code === "invalid_input" ? INVALID_PARAMS : INTERNAL_ERROR,
            error.message,
            { code: error.code },
          )
        }
        throw error
      }
    },
  },
]
