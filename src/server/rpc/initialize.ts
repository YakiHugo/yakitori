import type { InitializeParams } from "../../protocol/rpc-methods.ts"
import { invalidParams, isRecord, requireParamsRecord } from "./method-types.ts"

export function parseInitializeParams(params: unknown): InitializeParams {
  const record = requireParamsRecord(params, "initialize")
  const clientInfo = record.clientInfo
  if (!isRecord(clientInfo)) {
    throw invalidParams("clientInfo must be an object.")
  }
  const name = clientInfo.name
  const version = clientInfo.version
  if (typeof name !== "string" || name.trim() === "") {
    throw invalidParams("clientInfo.name must be a non-empty string.")
  }
  if (typeof version !== "string" || version.trim() === "") {
    throw invalidParams("clientInfo.version must be a non-empty string.")
  }
  return {
    clientInfo: { name, version },
    ...(record.capabilities === undefined
      ? {}
      : { capabilities: parseInitializeCapabilities(record.capabilities) }),
  }
}

function parseInitializeCapabilities(
  value: unknown,
): NonNullable<InitializeParams["capabilities"]> {
  if (!isRecord(value)) {
    throw invalidParams("capabilities must be an object.")
  }
  const experimentalApi = value.experimentalApi
  if (experimentalApi !== undefined && typeof experimentalApi !== "boolean") {
    throw invalidParams("capabilities.experimentalApi must be a boolean.")
  }
  const optOut = value.optOutNotificationMethods
  if (
    optOut !== undefined &&
    (!Array.isArray(optOut) ||
      !optOut.every((entry) => typeof entry === "string"))
  ) {
    throw invalidParams(
      "capabilities.optOutNotificationMethods must be an array of strings.",
    )
  }
  return {
    ...(experimentalApi === undefined ? {} : { experimentalApi }),
    ...(optOut === undefined ? {} : { optOutNotificationMethods: optOut }),
  }
}
