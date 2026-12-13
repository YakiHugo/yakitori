import type { FileChange, ToolExecutionItem } from "../protocol/events.ts"
import type { ExecutionEntry, ToolDiff } from "./execution-view.ts"
import { type Translate, translators } from "./i18n/messages.ts"

type ToolEntry = Extract<ExecutionEntry, { readonly kind: "tool" }>
type ExecutionOf<Type extends ToolExecutionItem["type"]> = Extract<
  ToolExecutionItem,
  { readonly type: Type }
>

export type FileTarget = {
  readonly kind: "file"
  readonly path: string
  readonly line?: number
}

export type UrlTarget = {
  readonly kind: "url"
  readonly url: string
}

export type SessionTarget = {
  readonly kind: "session"
  readonly sessionId: string
}

export type ToolTarget = FileTarget | UrlTarget | SessionTarget

export type FileMatch = {
  readonly line?: number
  readonly text?: string
}

export type FileMatchGroup = {
  readonly path: string
  readonly matches: readonly FileMatch[]
}

export type WebLink = {
  readonly title: string
  readonly url: string
}

export type ToolDetail =
  | {
      readonly kind: "file_excerpt"
      readonly path: string
      readonly content: string
      readonly startLine?: number
      readonly truncated: boolean
    }
  | {
      readonly kind: "file_matches"
      readonly groups: readonly FileMatchGroup[]
      readonly truncated: boolean
    }
  | {
      readonly kind: "file_list"
      readonly paths: readonly string[]
      readonly truncated: boolean
    }
  | {
      readonly kind: "diff"
      readonly path?: string
      readonly diff: ToolDiff
    }
  | {
      readonly kind: "file_changes"
      readonly changes: readonly FileChange[]
      readonly errorText?: string
    }
  | {
      readonly kind: "command"
      readonly command: string
      readonly resultText?: string
      readonly errorMessage?: string
    }
  | {
      readonly kind: "links"
      readonly links: readonly WebLink[]
      readonly summary?: string
      readonly fallbackText?: string
    }
  | {
      readonly kind: "collaboration"
      readonly request?: string
      readonly text?: string
      readonly receivers: readonly {
        readonly sessionId: string
        readonly path: string
      }[]
    }
  | { readonly kind: "text"; readonly text: string }

export type ToolPresentation = {
  readonly verb: string
  readonly activeVerb: string
  readonly subject: string
  readonly subjectTone: "code" | "text"
  readonly meta: readonly string[]
  readonly target?: ToolTarget
  readonly detail?: ToolDetail
}

export function presentTool(
  tool: ToolEntry,
  t: Translate = translators.en,
): ToolPresentation {
  const entry =
    tool.streamOutput === undefined
      ? tool
      : { ...tool, resultText: tool.streamOutput }
  switch (entry.execution.type) {
    case "command_execution":
      return presentRunCommand(entry, entry.execution, t)
    case "file_change":
      return presentDiff(entry, entry.execution, t)
    case "file_read":
      return presentReadFile(entry, entry.execution, t)
    case "file_search":
      return entry.execution.operation === "glob"
        ? presentGlob(entry, entry.execution, t)
        : presentGrep(entry, entry.execution, t)
    case "web_fetch":
      return presentWebFetch(entry, entry.execution, t)
    case "web_search":
      return presentWebSearch(entry, entry.execution, t)
    case "collaboration_tool_call":
      return presentCollaboration(entry, entry.execution, t)
    case "mcp_tool_call":
      return presentMcpToolCall(entry, entry.execution)
    case "dynamic_tool_call":
      return presentUnknown(entry, entry.execution)
    case "visualization": {
      const text = entry.execution.visualizationId
        ? t("Visualization accepted for this response.")
        : entry.resultErrorMessage
      return {
        verb: t("Create visualization"),
        activeVerb: t("Creating visualization"),
        subject: entry.execution.title,
        subjectTone: "text",
        meta: [],
        ...(text && { detail: { kind: "text" as const, text } }),
      }
    }
  }
}

function presentReadFile(
  entry: ToolEntry,
  execution: ExecutionOf<"file_read">,
  t: Translate,
): ToolPresentation {
  const result = execution.result
  const path = result?.path ?? execution.path
  const resultText = entry.resultText
  const isDirectory = result?.kind === "directory"
  const requestedOffset = execution.offset
  const offset =
    result?.range?.offset ??
    (requestedOffset !== undefined && requestedOffset > 0
      ? requestedOffset
      : undefined)
  const line = isDirectory ? undefined : offset
  const length = result?.range?.limit ?? execution.limit
  const meta = [
    offset !== undefined && length !== undefined && length > 0
      ? t(
          isDirectory ? "entries {0}–{1}" : "lines {0}–{1}",
          offset,
          offset + length - 1,
        )
      : undefined,
    result?.empty === true ? t("empty") : undefined,
    result?.truncated === true ? t("partial") : undefined,
  ].filter(isString)
  return {
    verb: t(isDirectory ? "List" : "Read"),
    activeVerb: t(isDirectory ? "Listing" : "Reading"),
    subject: path,
    subjectTone: "code",
    meta,
    target: {
      kind: "file",
      path,
      ...(line === undefined ? {} : { line }),
    },
    ...(resultText === undefined
      ? {}
      : entry.resultError
        ? { detail: { kind: "text" as const, text: resultText } }
        : isDirectory
          ? {
              detail: {
                kind: "file_list" as const,
                paths: directoryPaths(path, result?.entries ?? []),
                truncated: result?.truncated === true,
              },
            }
          : {
              detail: {
                kind: "file_excerpt" as const,
                path,
                content: resultText,
                ...(offset === undefined ? {} : { startLine: offset }),
                truncated: result?.truncated === true,
              },
            }),
  }
}

function presentGrep(
  entry: ToolEntry,
  execution: ExecutionOf<"file_search">,
  t: Translate,
): ToolPresentation {
  const result = execution.result
  const pattern = execution.pattern || "pattern"
  const path = result?.path ?? execution.path ?? "."
  const mode =
    result?.outputMode ?? execution.outputMode ?? "files_with_matches"
  const count = result?.count
  const parsed = fileSearchPresentation(result, mode)
  const fileCount = parsed.groups.length
  const meta = [
    count === undefined
      ? undefined
      : mode === "content"
        ? t(count === 1 ? "{0} match" : "{0} matches", count)
        : t(count === 1 ? "{0} file" : "{0} files", count),
    mode === "content" && fileCount > 0
      ? t(fileCount === 1 ? "{0} file" : "{0} files", fileCount)
      : undefined,
    result?.timedOut === true ? t("timed out") : undefined,
    result?.truncated === true ? t("partial") : undefined,
  ].filter(isString)

  return {
    verb: t("Search"),
    activeVerb: t("Searching"),
    subject: t("“{0}” in {1}", truncateLine(pattern, 96), path),
    subjectTone: "code",
    meta,
    ...grepDetail(entry, parsed, result?.truncated === true),
  }
}

function presentGlob(
  entry: ToolEntry,
  execution: ExecutionOf<"file_search">,
  t: Translate,
): ToolPresentation {
  const result = execution.result
  const pattern = execution.pattern || "files"
  const path = result?.path ?? execution.path
  const count = result?.count
  const paths = result?.paths ?? []
  return {
    verb: t("Find"),
    activeVerb: t("Finding"),
    subject:
      path === undefined || path === "."
        ? `“${truncateLine(pattern, 96)}”`
        : t("“{0}” in {1}", truncateLine(pattern, 96), path),
    subjectTone: "code",
    meta: [
      count === undefined
        ? undefined
        : t(count === 1 ? "{0} file" : "{0} files", count),
      result?.truncated === true ? t("partial") : undefined,
    ].filter(isString),
    ...(entry.resultText === undefined
      ? {}
      : entry.resultError === true || paths.length === 0
        ? { detail: { kind: "text" as const, text: entry.resultText } }
        : {
            detail: {
              kind: "file_list" as const,
              paths,
              truncated: result?.truncated === true,
            },
          }),
  }
}

function presentDiff(
  entry: ToolEntry,
  execution: ExecutionOf<"file_change">,
  t: Translate,
): ToolPresentation {
  const change = execution.changes[0]
  const sourcePath = change?.path ?? execution.request.paths[0] ?? "file"
  const movePath = change?.kind === "update" ? change.movePath : undefined
  const targetPath = movePath ?? sourcePath
  const operation = execution.request.operation
  const verb = operation === "write" ? "Write" : "Edit"
  const activeVerb = operation === "write" ? "Writing" : "Editing"
  const diff = change?.diff
  const counts = execution.changes.reduce(
    (total, current) => {
      const next =
        current.diff === undefined ? undefined : diffCounts(current.diff.text)
      return next === undefined
        ? total
        : {
            added: total.added + next.added,
            deleted: total.deleted + next.deleted,
          }
    },
    { added: 0, deleted: 0 },
  )
  const hasDiff = execution.changes.some(
    (current) => current.diff !== undefined,
  )
  const created = change?.kind === "add"
  const fileCount = execution.changes.length || execution.request.paths.length
  const multiple = fileCount > 1
  const errorText = entry.resultError ? entry.resultText : undefined
  const showChanges =
    execution.changes.length > 0 && (multiple || errorText !== undefined)
  return {
    verb: t(multiple ? "Change" : created ? "Create" : verb),
    activeVerb: t(multiple ? "Changing" : created ? "Creating" : activeVerb),
    subject: multiple
      ? t("{0} files", fileCount)
      : movePath === undefined
        ? sourcePath
        : `${sourcePath} → ${movePath}`,
    subjectTone: "code",
    meta: [
      hasDiff ? `+${counts.added} −${counts.deleted}` : undefined,
      execution.exact === false ||
      execution.changes.some((current) => current.diff?.truncated === true)
        ? t("partial")
        : undefined,
    ].filter(isString),
    ...(multiple
      ? {}
      : { target: { kind: "file" as const, path: targetPath } }),
    ...(showChanges
      ? {
          detail: {
            kind: "file_changes" as const,
            changes: execution.changes,
            ...(errorText === undefined ? {} : { errorText }),
          },
        }
      : diff === undefined
        ? entry.resultText === undefined
          ? {}
          : { detail: { kind: "text" as const, text: entry.resultText } }
        : { detail: { kind: "diff" as const, path: targetPath, diff } }),
  }
}

function presentRunCommand(
  entry: ToolEntry,
  execution: ExecutionOf<"command_execution">,
  t: Translate,
): ToolPresentation {
  const command = execution.command
  const description = execution.description?.trim() || undefined
  const intent =
    description === undefined ? commandIntent(command, t) : undefined
  return {
    verb: intent?.verb ?? t("Run"),
    activeVerb: intent?.activeVerb ?? t("Running"),
    subject: truncateLine(description ?? intent?.subject ?? command, 120),
    subjectTone:
      description === undefined && intent === undefined ? "code" : "text",
    meta: [],
    detail: {
      kind: "command",
      command,
      ...(entry.resultText === undefined
        ? {}
        : { resultText: entry.resultText }),
      ...(entry.resultErrorMessage === undefined
        ? {}
        : { errorMessage: entry.resultErrorMessage }),
    },
  }
}

type CommandIntent = Pick<ToolPresentation, "verb" | "activeVerb" | "subject">

function commandIntent(
  command: string,
  t: Translate,
): CommandIntent | undefined {
  if (/[;&|\n\r<>`$]/u.test(command)) return undefined
  const [program, action, argument] = command.trim().split(/\s+/u)
  if (program === "git") {
    const subject =
      action === "diff"
        ? t("Git changes")
        : action === "status"
          ? t("Git status")
          : action === "log"
            ? t("Git history")
            : undefined
    if (subject !== undefined)
      return { verb: t("View"), activeVerb: t("Viewing"), subject }
  }
  let task: string | undefined
  if (
    program !== undefined &&
    ["pnpm", "npm", "yarn", "bun"].includes(program)
  ) {
    if (action === "install")
      return {
        verb: t("Install"),
        activeVerb: t("Installing"),
        subject: t("dependencies"),
      }
    task = action === "run" ? argument : action
  } else if (program === "pytest" || (program === "go" && action === "test")) {
    task = "test"
  } else if (program === "cargo" || program === "make") {
    task = action
  }
  switch (task?.split(":", 1)[0]) {
    case "test":
      return { verb: t("Run"), activeVerb: t("Running"), subject: t("tests") }
    case "build":
      return {
        verb: t("Build"),
        activeVerb: t("Building"),
        subject: t("project"),
      }
    case "lint":
      return {
        verb: t("Lint"),
        activeVerb: t("Linting"),
        subject: t("project"),
      }
    case "typecheck":
      return {
        verb: t("Check"),
        activeVerb: t("Checking"),
        subject: t("types"),
      }
    default:
      return undefined
  }
}

function presentWebFetch(
  entry: ToolEntry,
  execution: ExecutionOf<"web_fetch">,
  t: Translate,
): ToolPresentation {
  const result = execution.result
  const url = result?.url ?? execution.url
  return {
    verb: t("Fetch"),
    activeVerb: t("Fetching"),
    subject: displayUrl(url),
    subjectTone: "code",
    meta: [
      result?.status.toString(),
      result?.truncated === true ? t("partial") : undefined,
    ].filter(isString),
    ...(isHttpUrl(url) ? { target: { kind: "url" as const, url } } : {}),
    ...(entry.resultText === undefined
      ? {}
      : { detail: { kind: "text" as const, text: entry.resultText } }),
  }
}

function presentWebSearch(
  entry: ToolEntry,
  execution: ExecutionOf<"web_search">,
  t: Translate,
): ToolPresentation {
  const query = execution.query
  const links = execution.result?.links ?? []
  const xSearch = execution.name === "x_search"
  const summary = xSearch ? stringOf(recordOf(entry.output)?.summary) : undefined
  return {
    verb: xSearch ? t("Search X") : t("Search web"),
    activeVerb: xSearch ? t("Searching X") : t("Searching web"),
    subject: `“${truncateLine(query, 110)}”`,
    subjectTone: "text",
    meta:
      links.length === 0
        ? []
        : [t(links.length === 1 ? "{0} result" : "{0} results", links.length)],
    ...(entry.resultText === undefined
      ? {}
      : {
          detail: {
            kind: "links" as const,
            links,
            ...(summary === undefined ? {} : { summary }),
            ...(links.length === 0 ? { fallbackText: entry.resultText } : {}),
          },
        }),
  }
}

function presentCollaboration(
  entry: ToolEntry,
  execution: ExecutionOf<"collaboration_tool_call">,
  t: Translate,
): ToolPresentation {
  const input = recordOf(execution.input)
  const [verb, activeVerb] = (
    {
      spawn: ["Spawn agent", "Spawning agent"],
      send_message: ["Message agent", "Messaging agent"],
      follow_up: ["Follow up", "Following up"],
      wait: ["Wait for agents", "Waiting for agents"],
      interrupt: ["Interrupt agent", "Interrupting agent"],
      list: ["List agents", "Listing agents"],
    } as const
  )[execution.action]
  const receiver =
    execution.receivers.length === 1 ? execution.receivers[0] : undefined
  const target =
    receiver?.path ??
    stringOf(input?.task_name) ??
    stringOf(input?.target) ??
    stringOf(input?.path_prefix)
  const request =
    stringOf(input?.message) ??
    (execution.description === execution.action
      ? undefined
      : execution.description)
  return {
    verb: t(verb),
    activeVerb: t(activeVerb),
    subject:
      execution.receivers.length > 1
        ? t("{0} agents", execution.receivers.length)
        : target === undefined
          ? ""
          : truncateLine(
              target.split("/").filter(Boolean).at(-1) ?? target,
              80,
            ),
    subjectTone: "text",
    meta:
      execution.receivers.length === 0
        ? []
        : execution.receivers.length === 1
          ? [execution.receivers[0]?.path ?? ""]
          : [t("{0} agents", execution.receivers.length)],
    ...(receiver === undefined
      ? {}
      : {
          target: {
            kind: "session" as const,
            sessionId: receiver.sessionId,
          },
        }),
    detail: {
      kind: "collaboration",
      ...(request === undefined ? {} : { request }),
      ...(entry.resultText === undefined ? {} : { text: entry.resultText }),
      receivers: execution.receivers,
    },
  }
}

function presentMcpToolCall(
  entry: ToolEntry,
  execution: ExecutionOf<"mcp_tool_call">,
): ToolPresentation {
  return {
    verb: humanize(execution.tool),
    activeVerb: `${humanize(execution.tool)}…`,
    subject: execution.server,
    subjectTone: "code",
    meta: ["MCP"],
    ...(entry.resultText === undefined
      ? {}
      : { detail: { kind: "text" as const, text: entry.resultText } }),
  }
}

function presentUnknown(
  entry: ToolEntry,
  execution: ExecutionOf<"dynamic_tool_call">,
): ToolPresentation {
  const subject = summarizeDynamicInput(execution.input)
  return {
    verb: humanize(execution.name),
    activeVerb: `${humanize(execution.name)}…`,
    subject,
    subjectTone: "text",
    meta: [],
    ...(entry.resultText === undefined
      ? {}
      : { detail: { kind: "text" as const, text: entry.resultText } }),
  }
}

function summarizeDynamicInput(input: unknown): string {
  const value = recordOf(input)
  const subject =
    stringOf(value?.description) ??
    stringOf(value?.path) ??
    stringOf(value?.query) ??
    stringOf(value?.message)
  return subject === undefined ? "" : truncateLine(subject, 120)
}

function fileSearchPresentation(
  result: ExecutionOf<"file_search">["result"],
  mode: string,
):
  | { readonly kind: "matches"; readonly groups: readonly FileMatchGroup[] }
  | {
      readonly kind: "files"
      readonly paths: readonly string[]
      readonly groups: readonly []
    } {
  if (mode !== "content") {
    const paths =
      result?.paths ?? result?.matches?.map((match) => match.path) ?? []
    return { kind: "files", paths, groups: [] }
  }
  const groups = new Map<string, FileMatch[]>()
  for (const match of result?.matches ?? []) {
    const entries = groups.get(match.path) ?? []
    entries.push({
      ...(match.line === undefined ? {} : { line: match.line }),
      ...(match.text === undefined ? {} : { text: match.text }),
    })
    groups.set(match.path, entries)
  }
  return {
    kind: "matches",
    groups: [...groups].map(([path, matches]) => ({ path, matches })),
  }
}

function grepDetail(
  entry: ToolEntry,
  parsed: ReturnType<typeof fileSearchPresentation>,
  truncated: boolean,
): Pick<ToolPresentation, "detail"> | Record<string, never> {
  if (entry.resultText === undefined) return {}
  if (
    entry.resultError === true ||
    (parsed.kind === "matches"
      ? parsed.groups.length === 0
      : parsed.paths.length === 0)
  ) {
    return { detail: { kind: "text", text: entry.resultText } }
  }
  return parsed.kind === "matches"
    ? {
        detail: {
          kind: "file_matches",
          groups: parsed.groups,
          truncated,
        },
      }
    : {
        detail: { kind: "file_list", paths: parsed.paths, truncated },
      }
}

function directoryPaths(
  directory: string,
  entries: readonly string[],
): string[] {
  return entries.map((name) =>
    directory === "." ? name : `${directory.replace(/\/$/, "")}/${name}`,
  )
}

function diffCounts(text: string): {
  readonly added: number
  readonly deleted: number
} {
  let added = 0
  let deleted = 0
  let oldRemaining = 0
  let newRemaining = 0
  for (const line of text.split("\n")) {
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line)
    if (hunk) {
      oldRemaining = Number(hunk[1] ?? 1)
      newRemaining = Number(hunk[2] ?? 1)
      continue
    }
    // Header-looking text inside a hunk is still changed source. Keep the
    // visible-row counts useful when a result is cut off partway through it.
    const inHunk = oldRemaining > 0 || newRemaining > 0
    if (!inHunk && (line.startsWith("+++") || line.startsWith("---"))) continue
    if (line.startsWith("+")) {
      added += 1
      newRemaining -= 1
    } else if (line.startsWith("-")) {
      deleted += 1
      oldRemaining -= 1
    } else if (line.startsWith(" ") && inHunk) {
      oldRemaining -= 1
      newRemaining -= 1
    }
  }
  return { added, deleted }
}

function displayUrl(value: string): string {
  try {
    const url = new URL(value)
    return `${url.hostname}${url.pathname === "/" ? "" : url.pathname}`
  } catch {
    return value
  }
}

function isHttpUrl(value: string): boolean {
  try {
    const protocol = new URL(value).protocol
    return protocol === "http:" || protocol === "https:"
  } catch {
    return false
  }
}

function humanize(value: string): string {
  const words = value.replaceAll("_", " ")
  return `${words.slice(0, 1).toUpperCase()}${words.slice(1)}`
}

function truncateLine(value: string, max: number): string {
  const singleLine = value.replace(/\s+/g, " ").trim()
  return singleLine.length <= max
    ? singleLine
    : `${singleLine.slice(0, max - 1)}…`
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function isString(value: string | undefined): value is string {
  return value !== undefined
}
