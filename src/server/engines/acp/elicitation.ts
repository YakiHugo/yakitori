import { isDeepStrictEqual } from "node:util"
import {
  ElicitRequestFormParamsSchema,
  type ElicitRequest,
  type ElicitResult,
} from "@modelcontextprotocol/sdk/types.js"
import type { PendingElicitation } from "../../../protocol/interactions.ts"
import { AcpRpcError, object } from "./stdio.ts"

export type AcpElicitor = (
  sessionId: string,
  params: ElicitRequest["params"],
  signal: AbortSignal,
  turn: NonNullable<PendingElicitation["turn"]>,
) => Promise<ElicitResult>

// agy also encodes fixed-choice questions as permission requests. Choice
// labels and permission kinds do not identify the answer: only optionId does.
export function antigravityChoiceForm(
  title: unknown,
  options: ReadonlyArray<{ id: string; label: string }>,
): ElicitRequest["params"] {
  if (
    !options.length ||
    options.some(({ id }) => !id.trim()) ||
    new Set(options.map(({ id }) => id)).size !== options.length
  )
    throw new AcpRpcError(
      -32602,
      "Expected distinct nonempty question option IDs",
    )
  return {
    mode: "form",
    message: typeof title === "string" ? title : "Choose an option.",
    requestedSchema: {
      type: "object",
      properties: {
        optionId: {
          type: "string",
          title: "Choice",
          oneOf: options.map(({ id, label }) => ({ const: id, title: label })),
        },
      },
      required: ["optionId"],
    },
  }
}

export function acpElicitationParams(
  params: Record<string, unknown>,
): ElicitRequest["params"] | undefined {
  const { message, mode } = params
  if (typeof message !== "string")
    throw new AcpRpcError(-32602, "Missing elicitation message")
  if (mode === "url") {
    const { url, elicitationId } = params
    const target = typeof url === "string" ? URL.parse(url) : null
    if (
      typeof elicitationId !== "string" ||
      !elicitationId ||
      typeof url !== "string" ||
      !target ||
      !["https:", "http:"].includes(target.protocol) ||
      target.username ||
      target.password
    )
      throw new AcpRpcError(
        -32602,
        "Expected an HTTP(S) elicitation URL and ID",
      )
    return { mode, message, url, elicitationId }
  }
  if (mode !== "form") return undefined
  const {
    title: _title,
    description: _description,
    _meta,
    ...schema
  } = object(params.requestedSchema)
  const requestedSchema: Record<string, unknown> = {
    type: "object",
    properties: {},
    ...schema,
  }
  if (requestedSchema.required === null) delete requestedSchema.required
  const result = ElicitRequestFormParamsSchema.safeParse({
    mode,
    message,
    requestedSchema,
  })
  // The MCP schema parser strips unknown constraints. Decline a form that
  // would change meaning if converted into the renderer's supported subset.
  if (
    !result.success ||
    !isDeepStrictEqual(requestedSchema, result.data.requestedSchema)
  )
    return undefined
  return result.data
}
