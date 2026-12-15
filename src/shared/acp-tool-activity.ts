import { createTwoFilesPatch } from "diff"
import type { FileChange, ToolExecutionDescriptor } from "../protocol/events.ts"
import type { ExecutionEntry } from "../protocol/execution-view.ts"
import { isJsonValue, type JsonValue } from "../protocol/json.ts"
import { acpBitmap, acpRecord, acpString } from "./acp-message-content.ts"

export type AcpToolEntry = Extract<ExecutionEntry, { kind: "tool" }>

// Bound the work of rendering a diff supplied by an external process.
const diffEditSafetyLimit = 2_000

function parseMcpArguments(value: unknown): JsonValue {
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (isJsonValue(parsed)) return parsed
      } catch {
        // Fall through to the raw string when arguments are not valid JSON.
      }
    }
    return value
  }
  return isJsonValue(value) ? value : {}
}

function parseAcpMcpCall(
  wire: Record<string, unknown>,
  rawInput: Record<string, unknown>,
):
  | Readonly<{ server: string; tool: string; arguments: JsonValue }>
  | undefined {
  const name = acpString(wire.name)
  const wrapper =
    Object.keys(rawInput).length > 0 ? rawInput : acpRecord(wire.args)
  const wrappedServer =
    acpString(wrapper.ServerName) ??
    (name === "call_mcp_tool" ? acpString(wrapper.serverName) : undefined)
  const wrappedTool =
    acpString(wrapper.ToolName) ??
    (name === "call_mcp_tool" ? acpString(wrapper.toolName) : undefined)
  if (wrappedServer !== undefined && wrappedTool !== undefined) {
    return {
      server: wrappedServer,
      tool: wrappedTool,
      arguments: parseMcpArguments(wrapper.Arguments ?? wrapper.arguments),
    }
  }
  const prefixed = name ? /^mcp__([^/\s]+?)__(.+)$/.exec(name) : null
  if (prefixed?.[1] && prefixed[2]) {
    return {
      server: prefixed[1],
      tool: prefixed[2],
      arguments: parseMcpArguments(wire.rawInput ?? wire.args),
    }
  }
  return undefined
}

export function projectAcpTool(
  wire: Record<string, unknown>,
  toolCallId: string,
  turnId: string,
  requiresPermission: boolean,
): AcpToolEntry {
  const input = acpRecord(wire.rawInput)
  const title = acpString(wire.title)
  const locations = new Map<string, { path: string; line?: number }>()
  for (const entry of Array.isArray(wire.locations) ? wire.locations : []) {
    const { path, line } = acpRecord(entry)
    if (typeof path !== "string" || !path.trim() || path.includes("\0"))
      continue
    const target =
      typeof line === "number" &&
      Number.isInteger(line) &&
      line > 0 &&
      line <= 0xffffffff
        ? { path, line }
        : { path }
    locations.set(JSON.stringify(target), target)
  }
  const location = locations.values().next().value
  const path = location?.path ?? acpString(input.path) ?? acpString(input.Path)
  const command =
    acpString(input.command) ??
    acpString(input.cmd) ??
    acpString(input.CommandLine)
  const line = location?.line
  const parts = Array.isArray(wire.content) ? wire.content.map(acpRecord) : []
  const images = parts.flatMap((part) => {
    if (part.type !== "content") return []
    const content = acpRecord(part.content)
    const image =
      content.type === "image"
        ? acpBitmap(content.mimeType, content.data)
        : undefined
    return image === undefined ? [] : [image]
  })
  const resultText =
    parts
      .flatMap((part) => {
        if (part.type === "content") {
          const content = acpRecord(part.content)
          return content.type === "text" && typeof content.text === "string"
            ? [content.text]
            : []
        }
        if (part.type === "terminal" && typeof part.terminalId === "string")
          return [`Terminal ${part.terminalId}`]
        return []
      })
      .join("\n") ||
    acpString(wire.rawOutput) ||
    acpString(acpRecord(wire.rawOutput).output)
  const changes = parts.flatMap((part): FileChange[] => {
    if (
      part.type !== "diff" ||
      typeof part.path !== "string" ||
      typeof part.newText !== "string"
    )
      return []
    const oldText = typeof part.oldText === "string" ? part.oldText : ""
    const added = part.oldText === null || part.oldText === undefined
    const text = createTwoFilesPatch(
      added ? "/dev/null" : part.path,
      part.path,
      oldText,
      part.newText,
      undefined,
      undefined,
      { maxEditLength: diffEditSafetyLimit },
    )
    return [
      {
        kind: added ? "add" : "update",
        path: part.path,
        ...(text === undefined
          ? {}
          : {
              diff: { format: "unified" as const, text, truncated: false },
            }),
      },
    ]
  })
  const mcp = parseAcpMcpCall(wire, input)
  let descriptor: ToolExecutionDescriptor = { type: "dynamic_tool_call" }
  if (mcp !== undefined) {
    descriptor = {
      type: "mcp_tool_call",
      server: mcp.server,
      tool: mcp.tool,
      arguments: mcp.arguments,
    }
  } else if (
    changes.length > 0 ||
    ((wire.kind === "edit" || wire.kind === "delete" || wire.kind === "move") &&
      path !== undefined)
  ) {
    descriptor = {
      type: "file_change",
      request: {
        operation: "edit",
        paths:
          changes.length > 0
            ? changes.map((change) => change.path)
            : path === undefined
              ? []
              : [path],
      },
      changes,
      ...(changes.some((change) => change.diff === undefined)
        ? { exact: false }
        : {}),
    }
  } else if (wire.kind === "read" && path !== undefined) {
    descriptor = {
      type: "file_read",
      path,
      ...(typeof line === "number" && Number.isSafeInteger(line) && line > 0
        ? { offset: line }
        : {}),
    }
  } else if (wire.kind === "execute" || command !== undefined) {
    // An approval title can arrive before the actual command.
    const commandLine = command ?? (requiresPermission ? undefined : title)
    if (commandLine !== undefined)
      descriptor = {
        type: "command_execution",
        command: commandLine,
        ...(title === undefined || title === commandLine
          ? {}
          : { description: title }),
      }
  } else if (wire.kind === "search") {
    descriptor = {
      type: "file_search",
      operation: "grep",
      pattern: acpString(input.pattern ?? input.query) ?? title ?? "",
      ...(path === undefined ? {} : { path }),
      lineNumbers: false,
    }
  } else if (wire.kind === "fetch") {
    const url = acpString(input.url)
    if (url !== undefined) descriptor = { type: "web_fetch", url }
  }
  const state =
    wire.status === "failed"
      ? "failed"
      : wire.status === "completed"
        ? "completed"
        : "requested"
  return {
    kind: "tool",
    origin: "engine",
    toolCallId: `acp:${toolCallId}`,
    turnId,
    execution: {
      ...descriptor,
      itemId: `acp:tool:${toolCallId}`,
      toolCallId: `acp:${toolCallId}`,
      name:
        mcp !== undefined
          ? `${mcp.server}__${mcp.tool}`
          : (acpString(wire.name) ?? title ?? "External tool"),
      input:
        mcp !== undefined
          ? mcp.arguments
          : isJsonValue(wire.rawInput)
            ? wire.rawInput
            : {},
      requiresPermission,
    },
    state,
    ...(locations.size === 0 ? {} : { locations: [...locations.values()] }),
    ...(images.length === 0 ? {} : { resultContent: images }),
    ...(resultText === undefined
      ? {}
      : state === "requested"
        ? { streamOutput: resultText }
        : { resultText }),
    ...(state === "failed" ? { resultError: true } : {}),
  }
}
