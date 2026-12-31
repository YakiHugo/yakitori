import { createTwoFilesPatch } from "diff"
import type { FileChange, ToolExecutionDescriptor } from "../protocol/events.ts"
import type { ExecutionEntry } from "../protocol/execution-view.ts"
import { isJsonValue, type JsonValue } from "../protocol/json.ts"
import { acpBitmap, acpRecord, acpString } from "./acp-message-content.ts"

export type AcpToolEntry = Extract<ExecutionEntry, { kind: "tool" }>

// Bound the work of rendering a diff supplied by an external process.
const diffEditSafetyLimit = 2_000

const genericCommandTitles = new Set([
  "bash",
  "shell",
  "terminal",
  "command",
  "run",
  "run command",
  "run_terminal_command",
  "execute",
  "execute command",
])

function acpCommand(value: unknown): string | undefined {
  const direct = acpString(value)
  if (direct !== undefined) return direct
  if (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((part): part is string => typeof part === "string")
  ) {
    const joined = value.join(" ").trim()
    return joined.length > 0 ? joined : undefined
  }
  return undefined
}

function acpToolIdentifier(wire: Record<string, unknown>): string | undefined {
  const meta = acpRecord(wire._meta)
  const claudeCode = acpRecord(meta.claudeCode)
  const xaiTool = acpRecord(meta["x.ai/tool"])
  return (
    acpString(wire.name) ??
    acpString(claudeCode.toolName) ??
    acpString(xaiTool.name) ??
    acpString(meta.toolName)
  )
}

function parseJsonRecord(value: unknown): Record<string, unknown> {
  if (typeof value === "string") {
    const trimmed = value.trim()
    if (trimmed.startsWith("{")) {
      try {
        return acpRecord(JSON.parse(trimmed))
      } catch {
        return {}
      }
    }
    return {}
  }
  return acpRecord(value)
}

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
  const name = acpToolIdentifier(wire)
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
  const xaiTool = acpRecord(acpRecord(wire._meta)["x.ai/tool"])
  const xaiMcp =
    xaiTool.namespace === "mcp" || acpString(rawInput.variant) === "MCP"
  const candidates = [name, acpString(wire.title)]
  for (const candidate of candidates) {
    const prefixed = candidate ? /^mcp__([^/\s]+?)__(.+)$/.exec(candidate) : null
    if (prefixed?.[1] && prefixed[2]) {
      return {
        server: prefixed[1],
        tool: prefixed[2],
        arguments: parseMcpArguments(wire.rawInput ?? wire.args),
      }
    }
    if (xaiMcp && candidate) {
      const split = /^([^/\s]+?)__(.+)$/.exec(candidate)
      if (split?.[1] && split[2]) {
        return {
          server: split[1],
          tool: split[2],
          arguments: parseMcpArguments(wire.rawInput ?? wire.args),
        }
      }
    }
  }
  return undefined
}

function isXSearchCall(
  identifier: string | undefined,
  title: string | undefined,
  input: Record<string, unknown>,
  output: Record<string, unknown>,
): boolean {
  const outputName = acpString(output.name)
  return (
    acpString(input.variant) === "XSearch" ||
    (identifier !== undefined &&
      /^x[_-]?(?:search|keyword_search|semantic_search|user_search|thread_fetch)$/iu.test(
        identifier,
      )) ||
    (outputName !== undefined &&
      /^x_(?:keyword_search|semantic_search|user_search|thread_fetch)$/iu.test(
        outputName,
      )) ||
    (title !== undefined && /^x\s*search\b/iu.test(title.trim()))
  )
}

function isWebSearchCall(
  identifier: string | undefined,
  title: string | undefined,
  input: Record<string, unknown>,
  output: Record<string, unknown>,
  path: string | undefined,
): boolean {
  if (path !== undefined) return false
  if (isXSearchCall(identifier, title, input, output)) return true
  if (acpString(input.variant) === "WebSearch") return true
  if (
    identifier !== undefined &&
    /^(web[_-]?search|google[_-]?web[_-]?search)$/iu.test(identifier)
  ) {
    return true
  }
  if (
    title !== undefined &&
    /^(web\s*search|search\s+web)\b/iu.test(title.trim())
  ) {
    return true
  }
  if (Object.keys(acpRecord(output.action)).length > 0) return true
  return (
    acpString(input.query ?? input.q) !== undefined &&
    acpString(input.pattern) === undefined &&
    acpString(input.glob) === undefined &&
    acpString(input.glob_pattern) === undefined &&
    acpString(input.regex) === undefined
  )
}

function searchTitleQuery(title: string | undefined): string | undefined {
  if (title === undefined) return undefined
  const trimmed = title.trim()
  if (/^(?:web\s*search|search\s+web|x\s*search)\s*:?$/iu.test(trimmed)) {
    return undefined
  }
  const prefixed = /^(?:web\s*search|search\s+web|x\s*search)\s*:\s*(.+)$/iu.exec(
    trimmed,
  )
  if (prefixed?.[1]) return prefixed[1].trim() || undefined
  return trimmed || undefined
}

function acpWebSearchLinks(
  action: Record<string, unknown>,
): ReadonlyArray<Readonly<{ title: string; url: string }>> {
  if (!Array.isArray(action.sources)) return []
  const seen = new Set<string>()
  const links: Array<Readonly<{ title: string; url: string }>> = []
  for (const item of action.sources) {
    const source = acpRecord(item)
    const url = acpString(source.url)
    if (url === undefined || seen.has(url)) continue
    const parsed = URL.parse(url)
    if (
      parsed === null ||
      (parsed.protocol !== "https:" && parsed.protocol !== "http:")
    ) {
      continue
    }
    seen.add(url)
    links.push({ title: acpString(source.title) ?? url, url })
  }
  return links
}

function isGlobSearchCall(
  identifier: string | undefined,
  title: string | undefined,
  input: Record<string, unknown>,
): boolean {
  if (
    identifier !== undefined &&
    /^(glob|find[_-]?by[_-]?name|find[_-]?files|list[_-]?files)$/iu.test(
      identifier,
    )
  ) {
    return true
  }
  if (
    acpString(input.glob) !== undefined ||
    acpString(input.glob_pattern) !== undefined
  ) {
    return true
  }
  return title !== undefined && /^(glob|find\s+files?)\b/iu.test(title.trim())
}

function commandDescription(
  title: string | undefined,
  commandLine: string,
): string | undefined {
  if (title === undefined) return undefined
  const trimmed = title.trim()
  const commandTrimmed = commandLine.trim()
  if (
    trimmed.length === 0 ||
    trimmed === commandTrimmed ||
    genericCommandTitles.has(trimmed.toLowerCase()) ||
    trimmed === `Execute \`${commandTrimmed}\`` ||
    trimmed === `Run \`${commandTrimmed}\`` ||
    trimmed === `[bg] ${commandTrimmed}`
  ) {
    return undefined
  }
  return title
}

export function projectAcpTool(
  wire: Record<string, unknown>,
  toolCallId: string,
  turnId: string,
  requiresPermission: boolean,
): AcpToolEntry {
  const input = acpRecord(wire.rawInput)
  const rawOutput = acpRecord(wire.rawOutput)
  const xaiTool = acpRecord(acpRecord(wire._meta)["x.ai/tool"])
  const xaiInput = acpRecord(xaiTool.input)
  const title = acpString(wire.title)
  const identifier = acpToolIdentifier(wire)
  const xaiKind = acpString(xaiTool.kind)
  const kind =
    acpString(wire.kind) ??
    (xaiKind === "web_fetch"
      ? "fetch"
      : xaiKind === "web_search"
        ? "search"
        : xaiKind)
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
  const locationList = [...locations.values()]
  const location = locationList[0]
  const path =
    location?.path ??
    acpString(input.path) ??
    acpString(input.Path) ??
    acpString(input.file_path) ??
    acpString(input.filePath) ??
    acpString(input.target_file) ??
    acpString(xaiInput.path)
  const movePath =
    acpString(input.new_path) ??
    acpString(input.newPath) ??
    acpString(input.destination) ??
    acpString(input.to) ??
    locationList[1]?.path
  const command =
    acpCommand(input.command) ??
    acpCommand(input.cmd) ??
    acpCommand(input.CommandLine)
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
    acpString(rawOutput.output) ||
    acpString(acpRecord(rawOutput.Result).output)
  const diffChanges = parts.flatMap((part): FileChange[] => {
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
  // Direct engines may already supply unified patches, including renames.
  for (const entry of Array.isArray(wire.fileChanges) ? wire.fileChanges : []) {
    const { kind, path, movePath, diff } = acpRecord(entry)
    if (
      (kind !== "add" && kind !== "delete" && kind !== "update") ||
      typeof path !== "string" ||
      !path.trim() ||
      path.includes("\0")
    )
      continue
    const patch = acpRecord(diff)
    diffChanges.push({
      kind,
      path,
      ...(kind === "update" && typeof movePath === "string" && { movePath }),
      ...(patch.format === "unified" &&
        typeof patch.text === "string" && {
          diff: {
            format: "unified",
            text: patch.text,
            truncated: patch.truncated === true,
          },
        }),
    })
  }
  const mcp = parseAcpMcpCall(wire, input)
  let descriptor: ToolExecutionDescriptor = { type: "dynamic_tool_call" }
  let resolvedName: string | undefined
  if (mcp !== undefined) {
    descriptor = {
      type: "mcp_tool_call",
      server: mcp.server,
      tool: mcp.tool,
      arguments: mcp.arguments,
    }
  } else if (
    diffChanges.length > 0 ||
    ((kind === "edit" ||
      kind === "write" ||
      kind === "delete" ||
      kind === "move") &&
      path !== undefined)
  ) {
    const operation =
      kind === "delete"
        ? "delete"
        : kind === "move"
          ? "move"
          : kind === "write"
            ? "write"
            : "edit"
    const changes: FileChange[] =
      diffChanges.length > 0
        ? diffChanges
        : path === undefined
          ? []
          : operation === "delete"
            ? [{ kind: "delete", path }]
            : operation === "move" && movePath !== undefined
              ? [{ kind: "update", path, movePath }]
              : []
    descriptor = {
      type: "file_change",
      request: {
        operation,
        paths:
          diffChanges.length > 0
            ? diffChanges.map((change) => change.path)
            : path === undefined
              ? []
              : [path],
      },
      changes,
      ...(diffChanges.some((change) => change.diff === undefined)
        ? { exact: false }
        : {}),
    }
  } else if (kind === "read" && path !== undefined) {
    descriptor = {
      type: "file_read",
      path,
      ...(typeof line === "number" && Number.isSafeInteger(line) && line > 0
        ? { offset: line }
        : {}),
    }
  } else if (
    kind === "execute" ||
    (kind === undefined && command !== undefined)
  ) {
    // An approval title can arrive before the actual command.
    const commandLine = command ?? (requiresPermission ? undefined : title)
    if (commandLine !== undefined) {
      const description =
        acpString(input.description) ??
        acpString(xaiInput.description) ??
        commandDescription(title, commandLine)
      descriptor = {
        type: "command_execution",
        command: commandLine,
        ...(description === undefined ? {} : { description }),
      }
    }
  } else if (kind === "search") {
    if (isWebSearchCall(identifier, title, input, rawOutput, path)) {
      const xSearch = isXSearchCall(identifier, title, input, rawOutput)
      if (xSearch) {
        const outputInput = parseJsonRecord(rawOutput.input)
        const postId =
          acpString(outputInput.post_id) ?? acpString(input.post_id)
        const outputName = acpString(rawOutput.name)
        const query =
          acpString(input.query ?? input.q ?? input.pattern) ??
          acpString(outputInput.query ?? outputInput.q) ??
          searchTitleQuery(title)
        if (
          (outputName === "x_thread_fetch" ||
            (postId !== undefined && query === undefined)) &&
          postId !== undefined &&
          /^\d+$/.test(postId)
        ) {
          resolvedName = outputName ?? "x_thread_fetch"
          descriptor = {
            type: "web_fetch",
            url: `https://x.com/i/status/${postId}`,
          }
        } else {
          resolvedName = "x_search"
          descriptor = {
            type: "web_search",
            query: query ?? postId ?? "",
          }
        }
      } else {
        const action = acpRecord(rawOutput.action)
        const actionType = acpString(action.type)
        const actionUrl = acpString(action.url)
        if (
          (actionType === "open_page" || actionType === "find_in_page") &&
          actionUrl !== undefined
        ) {
          descriptor = { type: "web_fetch", url: actionUrl }
        } else {
          const links = acpWebSearchLinks(action)
          descriptor = {
            type: "web_search",
            query:
              acpString(input.query ?? input.q ?? input.pattern) ??
              acpString(action.query ?? action.pattern) ??
              searchTitleQuery(title) ??
              "",
            ...(links.length === 0 ? {} : { result: { links } }),
          }
        }
      }
    } else {
      const glob = isGlobSearchCall(identifier, title, input)
      descriptor = {
        type: "file_search",
        operation: glob ? "glob" : "grep",
        pattern:
          acpString(
            glob
              ? (input.pattern ?? input.glob ?? input.glob_pattern ?? input.query)
              : (input.pattern ?? input.query ?? input.regex),
          ) ??
          title ??
          "",
        ...(path === undefined ? {} : { path }),
        lineNumbers: false,
      }
    }
  } else if (kind === "fetch") {
    const url = acpString(input.url) ?? acpString(input.uri) ?? acpString(input.Url)
    if (url !== undefined) descriptor = { type: "web_fetch", url }
  }
  const state =
    wire.status === "failed"
      ? "failed"
      : wire.status === "completed"
        ? "completed"
        : wire.status === "cancelled"
          ? "interrupted"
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
          : (resolvedName ?? identifier ?? title ?? "External tool"),
      input:
        mcp !== undefined
          ? mcp.arguments
          : isJsonValue(wire.rawInput)
            ? wire.rawInput
            : {},
      requiresPermission,
    },
    ...(title === undefined ? {} : { title }),
    state,
    ...(locationList.length === 0 ? {} : { locations: locationList }),
    ...(images.length === 0 ? {} : { resultContent: images }),
    ...(resultText === undefined
      ? {}
      : state === "requested"
        ? { streamOutput: resultText }
        : { resultText }),
    ...(state === "failed" ? { resultError: true } : {}),
  }
}
