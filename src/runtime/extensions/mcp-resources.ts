import type { JsonValue } from "../../kernel/index.ts"
import type { McpClient } from "./mcp-client.ts"
import { mcpResponseFailure, mcpResult } from "../tools/mcp-result.ts"
import type {
  RuntimeTool,
  ToolExecutionContext,
  ToolFailure,
} from "../tools/types.ts"

export function mcpResourceTools(
  serverName: string,
  client: McpClient,
  names: Readonly<{
    namespace: string
    tool(raw: string, identity?: string): string
  }>,
  enabled: (name: string) => boolean,
  markUsed: (context: ToolExecutionContext) => void,
): RuntimeTool[] {
  if (!client.hasResources()) return []
  return (
    ["list_resources", "list_resource_templates", "read_resource"] as const
  )
    .filter(enabled)
    .map((operation) => ({
      toolName: {
        namespace: names.namespace,
        name: names.tool(operation, `host:${operation}`),
      },
      exposure: "deferred",
      search: {
        source: serverName,
        searchText: `${serverName} MCP resources ${operation}`,
      },
      description:
        operation === "read_resource"
          ? `Read a resource URI from MCP server ${serverName}. Use a URI from list_resources or expand a URI template from list_resource_templates.`
          : `List ${operation === "list_resources" ? "resources" : "resource URI templates"} from MCP server ${serverName}. Pass nextCursor as cursor to retrieve the next page.`,
      inputSchema: {
        type: "object",
        properties:
          operation === "read_resource"
            ? {
                uri: {
                  type: "string",
                  description: "The resource URI to read.",
                },
              }
            : {
                cursor: {
                  type: "string",
                  description: "The nextCursor from the previous page.",
                },
              },
        required: operation === "read_resource" ? ["uri"] : [],
        additionalProperties: false,
      },
      effect: "observe",
      supportsParallelToolCalls: true,
      approvalRequirement: { kind: "none" },
      async execute(input, context) {
        context.signal?.throwIfAborted()
        if (typeof input !== "object" || input === null || Array.isArray(input))
          return invalidArguments("MCP resource arguments must be an object.")
        if (
          Object.keys(input).some(
            (key) => key !== (operation === "read_resource" ? "uri" : "cursor"),
          )
        )
          return invalidArguments("Unknown MCP resource argument.")
        if (operation === "read_resource") {
          if (
            !("uri" in input) ||
            typeof input.uri !== "string" ||
            input.uri.length === 0
          )
            return invalidArguments(
              "MCP resource URI must be a nonempty string.",
            )
          markUsed(context)
          return client.readResource(input.uri, context).then(
            (result) =>
              mcpResult(
                {
                  content: result.contents.map((resource) => ({
                    type: "resource",
                    resource,
                  })) as JsonValue[],
                  ...(result._meta === undefined
                    ? {}
                    : { _meta: result._meta as JsonValue }),
                },
                context,
              ),
            mcpResponseFailure,
          )
        }
        const cursor = "cursor" in input ? input.cursor : undefined
        if (
          cursor !== undefined &&
          (typeof cursor !== "string" || Buffer.byteLength(cursor) > 64 * 1024)
        )
          return invalidArguments(
            "MCP resource cursor must be a string within the host 64 KiB framing boundary.",
          )
        markUsed(context)
        const request =
          operation === "list_resources"
            ? client.listResources(cursor, context.signal).then((result) => ({
                result,
                key: "resources",
                entries: result.resources,
              }))
            : client
                .listResourceTemplates(cursor, context.signal)
                .then((result) => ({
                  result,
                  key: "resourceTemplates",
                  entries: result.resourceTemplates,
                }))
        return request.then(async ({ result, key, entries }) => {
          const { _meta, ...page } = result
          const output = {
            content: [{ type: "text", text: JSON.stringify(page) }],
            ...(_meta === undefined ? {} : { _meta: _meta as JsonValue }),
          }
          if (!entries.some((entry) => entry._meta !== undefined))
            return mcpResult(output, context)
          // Each descriptor can carry its own protocol metadata. Keep the full
          // page in the host receipt and project the same public page to scripts and models.
          const publicPage = {
            ...page,
            [key]: entries.map(({ _meta, ...entry }) => entry),
          }
          const projected = await mcpResult(
            {
              content: [{ type: "text", text: JSON.stringify(publicPage) }],
            },
            context,
          )
          return { ...projected, output }
        }, mcpResponseFailure)
      },
    }))
}

function invalidArguments(message: string): ToolFailure {
  return { ok: false, code: "invalid_tool_input", message, content: message }
}
