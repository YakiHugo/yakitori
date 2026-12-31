import { computerUseServerName } from "../protocol/connections.ts"
import type { FileChange, ToolExecutionItem } from "../protocol/events.ts"
import {
  type ComputerAppContext,
  EMPTY_COMPUTER_APP_CONTEXT,
  isComputerToolExecution,
  resolveComputerAppName,
} from "./computer-activity.ts"
import type { ExecutionEntry, ToolDiff } from "../shared/execution-view.ts"
import { type Translate, translators } from "./i18n/messages.ts"

type ToolEntry = Extract<ExecutionEntry, { readonly kind: "tool" }>
type ExecutionOf<Type extends ToolExecutionItem["type"]> = Extract<
  ToolExecutionItem,
  { readonly type: Type }
>

export type ToolIconName =
  | "terminal"
  | "code"
  | "file_read"
  | "folder"
  | "image"
  | "file_edit"
  | "file_delete"
  | "file_move"
  | "search"
  | "globe"
  | "skill"
  | "users"
  | "thread"
  | "monitor"
  | "tool"
  | "visualization"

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
  readonly icon: ToolIconName
  readonly verb: string
  readonly activeVerb: string
  readonly subject: string
  readonly subjectTone: "code" | "text"
  readonly meta: readonly string[]
  readonly hasNotice?: boolean
  readonly target?: ToolTarget
  readonly detail?: ToolDetail
}

export function presentTool(
  tool: ToolEntry,
  t: Translate = translators.en,
  computerContext: ComputerAppContext = EMPTY_COMPUTER_APP_CONTEXT,
): ToolPresentation {
  if (tool.state === "skipped") {
    return {
      icon: tool.execution.type === "command_execution" ? "terminal" : "tool",
      verb: tool.execution.name,
      activeVerb: tool.execution.name,
      subject:
        tool.execution.type === "command_execution"
          ? tool.execution.command
          : "",
      subjectTone: "code",
      meta: [],
      detail: {
        kind: "text",
        text: t("New input arrived before this tool started. It did not run."),
      },
    }
  }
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
      return presentMcpToolCall(entry, entry.execution, t, computerContext)
    case "dynamic_tool_call":
      return presentDynamicToolCall(entry, entry.execution, t)
    case "visualization": {
      const text = entry.execution.visualizationId
        ? t("Visualization accepted for this response.")
        : entry.resultErrorMessage
      return {
        icon: "visualization",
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
    icon: isDirectory ? "folder" : "file_read",
    verb: t(isDirectory ? "List" : "Read"),
    activeVerb: t(isDirectory ? "Listing" : "Reading"),
    subject: path,
    subjectTone: "code",
    meta,
    ...(result?.truncated === true ? { hasNotice: true } : {}),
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
    icon: "search",
    verb: t("Search"),
    activeVerb: t("Searching"),
    subject: t("“{0}” in {1}", truncateLine(pattern, 96), path),
    subjectTone: "code",
    meta,
    ...(result?.timedOut === true || result?.truncated === true
      ? { hasNotice: true }
      : {}),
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
    icon: "search",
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
    ...(result?.truncated === true ? { hasNotice: true } : {}),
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
  const deleted =
    change?.kind === "delete" ||
    (execution.changes.length === 0 && operation === "delete")
  const moved =
    movePath !== undefined ||
    (execution.changes.length === 0 && operation === "move")
  const fileCount = execution.changes.length || execution.request.paths.length
  const multiple = fileCount > 1
  const errorText = entry.resultError ? entry.resultText : undefined
  const showChanges =
    execution.changes.length > 0 && (multiple || errorText !== undefined)
  const isPartial =
    execution.exact === false ||
    execution.changes.some((current) => current.diff?.truncated === true)
  const [verbKey, activeVerbKey, icon] = multiple
    ? (["Change", "Changing", "file_edit"] as const)
    : deleted
      ? (["Delete", "Deleting", "file_delete"] as const)
      : moved
        ? (["Move", "Moving", "file_move"] as const)
        : created
          ? (["Create", "Creating", "file_edit"] as const)
          : operation === "write"
            ? (["Write", "Writing", "file_edit"] as const)
            : (["Edit", "Editing", "file_edit"] as const)
  return {
    icon,
    verb: t(verbKey),
    activeVerb: t(activeVerbKey),
    subject: multiple
      ? t("{0} files", fileCount)
      : movePath === undefined
        ? sourcePath
        : `${sourcePath} → ${movePath}`,
    subjectTone: "code",
    meta: [
      hasDiff ? `+${counts.added} −${counts.deleted}` : undefined,
      isPartial ? t("partial") : undefined,
    ].filter(isString),
    ...(isPartial ? { hasNotice: true } : {}),
    ...(multiple || deleted
      ? {}
      : { target: { kind: "file", path: targetPath } }),
    ...(showChanges
      ? {
          detail: {
            kind: "file_changes",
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
    icon: "terminal",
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
    icon: "globe",
    verb: t("Fetch"),
    activeVerb: t("Fetching"),
    subject: displayUrl(url),
    subjectTone: "code",
    meta: [
      result?.status.toString(),
      result?.truncated === true ? t("partial") : undefined,
    ].filter(isString),
    ...(result?.truncated === true ? { hasNotice: true } : {}),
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
  const query = execution.query.trim()
  const links = execution.result?.links ?? []
  const xSearch = execution.name === "x_search"
  const summary = xSearch ? stringOf(recordOf(entry.output)?.summary) : undefined
  return {
    icon: "globe",
    verb: xSearch ? t("Search X") : t("Search web"),
    activeVerb: xSearch ? t("Searching X") : t("Searching web"),
    subject: query === "" ? "" : `“${truncateLine(query, 110)}”`,
    subjectTone: "text",
    meta:
      links.length === 0
        ? []
        : [t(links.length === 1 ? "{0} result" : "{0} results", links.length)],
    ...(entry.resultText === undefined && links.length === 0
      ? {}
      : {
          detail: {
            kind: "links" as const,
            links,
            ...(summary === undefined ? {} : { summary }),
            ...(links.length === 0 && entry.resultText !== undefined
              ? { fallbackText: entry.resultText }
              : {}),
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
    icon: "users",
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
  t: Translate,
  computerContext: ComputerAppContext,
): ToolPresentation {
  if (execution.server === computerUseServerName)
    return presentComputerToolCall(entry, execution, t, computerContext)

  if (execution.server === "yakitori") {
    const known = presentKnownNamedTool(
      entry,
      execution.tool,
      execution.arguments,
      t,
    )
    if (known !== undefined) return known
  }

  const args = recordOf(execution.arguments)
  if (execution.tool === "read_resource") {
    const uri = nonEmptyString(args?.uri)
    return {
      icon: "file_read",
      verb: t("Read resource"),
      activeVerb: t("Reading resource"),
      subject: truncateLine(uri ?? execution.server, 120),
      subjectTone: "code",
      meta: uri === undefined ? [] : [execution.server],
      ...(entry.resultText === undefined
        ? {}
        : { detail: { kind: "text" as const, text: entry.resultText } }),
    }
  }
  if (
    execution.tool === "list_resources" ||
    execution.tool === "list_resource_templates"
  ) {
    return {
      icon: "folder",
      verb: t("List resources"),
      activeVerb: t("Listing resources"),
      subject: execution.server,
      subjectTone: "text",
      meta: [],
      ...(entry.resultText === undefined
        ? {}
        : { detail: { kind: "text" as const, text: entry.resultText } }),
    }
  }

  const summary = summarizeDynamicInput(execution.arguments)
  const verb = humanize(execution.tool)
  return {
    icon: "tool",
    verb,
    activeVerb: `${verb}…`,
    subject: summary || execution.server,
    subjectTone: summary ? "text" : "code",
    meta: summary ? [execution.server] : [],
    ...(entry.resultText === undefined
      ? {}
      : { detail: { kind: "text" as const, text: entry.resultText } }),
  }
}

export type ComputerBatchPresentation = Readonly<{
  headline: string
  subtitle: string
  active: boolean
  failed: boolean
  interrupted: boolean
}>

export function presentComputerBatch(
  entries: readonly [ToolEntry, ...ToolEntry[]],
  t: Translate = translators.en,
  computerContext: ComputerAppContext = EMPTY_COMPUTER_APP_CONTEXT,
  current = false,
): ComputerBatchPresentation {
  const activeEntry = entries.findLast((entry) => entry.state === "requested")
  const failed = entries.some(
    (entry) => entry.state === "failed" || entry.resultError === true,
  )
  const interrupted = entries.some((entry) => entry.state === "interrupted")
  const active =
    activeEntry !== undefined || (current && !failed && !interrupted)

  let headline: string
  if (activeEntry) {
    const action = presentTool(activeEntry, t, computerContext)
    headline = [action.activeVerb, action.subject].filter(Boolean).join(" ")
  } else if (active || entries.length === 1) {
    const single = presentTool(entries.at(-1) ?? entries[0], t, computerContext)
    headline = [single.verb, single.subject].filter(Boolean).join(" ")
  } else {
    const allObserve = entries.every(
      (entry) =>
        isComputerToolExecution(entry.execution) &&
        entry.execution.tool === "observe",
    )
    const allList =
      allObserve &&
      entries.every((entry) => {
        if (!isComputerToolExecution(entry.execution)) return false
        const args =
          recordOf(entry.execution.arguments) ?? recordOf(entry.execution.input)
        return stringOf(args?.action) === "list"
      })
    let appName: string | undefined
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const candidate = entries[index]
      if (candidate === undefined) continue
      const resolved = resolveComputerAppName(candidate, computerContext)
      if (resolved !== undefined) {
        appName = resolved
        break
      }
    }
    if (allList) headline = t("Listed Mac apps")
    else if (allObserve)
      headline =
        appName === undefined
          ? t("Looked at desktop")
          : t("Looked at {0}", appName)
    else
      headline =
        appName === undefined ? t("Used computer") : t("Used {0}", appName)
  }

  const subtitle = activeEntry
    ? t("Using computer")
    : active
      ? t("Waiting for the next step")
      : t(
          entries.length === 1
            ? "Computer · {0} action"
            : "Computer · {0} actions",
          entries.length,
        )

  return { headline, subtitle, active, failed, interrupted }
}

function presentComputerToolCall(
  entry: ToolEntry,
  execution: ExecutionOf<"mcp_tool_call">,
  t: Translate,
  computerContext: ComputerAppContext,
): ToolPresentation {
  // Never echo typed text, pasted/clipboard payloads, or field selectors in the header.
  const args = recordOf(execution.arguments) ?? recordOf(execution.input)
  const action = stringOf(args?.action)
  const appName = resolveComputerAppName(entry, computerContext)
  const detail =
    entry.resultText === undefined
      ? undefined
      : { kind: "text" as const, text: entry.resultText }

  let verb: string
  let activeVerb: string
  let subject = ""
  let subjectTone: "code" | "text" = "text"

  if (execution.tool === "observe") {
    switch (action) {
      case "list":
        verb = t("Listed Mac apps")
        activeVerb = t("Listing Mac apps")
        break
      case "query":
        verb = appName ? t("Inspected {0}", appName) : t("Inspected desktop")
        activeVerb = appName
          ? t("Inspecting {0}", appName)
          : t("Inspecting desktop")
        break
      case "zoom":
        verb = appName
          ? t("Zoomed in on {0}", appName)
          : t("Zoomed in on screen")
        activeVerb = appName
          ? t("Zooming in on {0}", appName)
          : t("Zooming in on screen")
        break
      case "wait_for":
      case "wait_for_change":
        verb = appName ? t("Waited for {0}", appName) : t("Waited for screen")
        activeVerb = appName
          ? t("Waiting for {0}", appName)
          : t("Waiting for screen")
        break
      default:
        verb = appName ? t("Looked at {0}", appName) : t("Looked at desktop")
        activeVerb = appName
          ? t("Looking at {0}", appName)
          : t("Looking at desktop")
    }
  } else if (execution.tool === "input") {
    switch (action) {
      case "click":
      case "press":
        verb = appName ? t("Clicked in {0}", appName) : t("Clicked")
        activeVerb = appName ? t("Clicking in {0}", appName) : t("Clicking")
        break
      case "type":
        verb = appName ? t("Typed text in {0}", appName) : t("Typed text")
        activeVerb = appName
          ? t("Typing text in {0}", appName)
          : t("Typing text")
        break
      case "key": {
        verb = appName ? t("Pressed key in {0}", appName) : t("Pressed key")
        activeVerb = appName
          ? t("Pressing key in {0}", appName)
          : t("Pressing key")
        const key = stringOf(args?.key)
        if (key) {
          subject = truncateLine(key, 48)
          subjectTone = "code"
        }
        break
      }
      case "keys": {
        verb = appName ? t("Pressed keys in {0}", appName) : t("Pressed keys")
        activeVerb = appName
          ? t("Pressing keys in {0}", appName)
          : t("Pressing keys")
        const keys = Array.isArray(args?.keys)
          ? args.keys.filter((value): value is string => typeof value === "string")
          : []
        if (keys.length > 0 && keys.length <= 3) {
          subject = truncateLine(keys.join(" "), 48)
          subjectTone = "code"
        }
        break
      }
      case "paste":
        verb = appName ? t("Pasted in {0}", appName) : t("Pasted")
        activeVerb = appName ? t("Pasting in {0}", appName) : t("Pasting")
        break
      case "scroll":
        verb = appName ? t("Scrolled in {0}", appName) : t("Scrolled")
        activeVerb = appName ? t("Scrolling in {0}", appName) : t("Scrolling")
        break
      case "drag":
        verb = appName ? t("Dragged in {0}", appName) : t("Dragged")
        activeVerb = appName ? t("Dragging in {0}", appName) : t("Dragging")
        break
      case "hover":
        verb = appName ? t("Hovered in {0}", appName) : t("Hovered")
        activeVerb = appName ? t("Hovering in {0}", appName) : t("Hovering")
        break
      case "set_value":
        verb = appName ? t("Updated field in {0}", appName) : t("Updated field")
        activeVerb = appName
          ? t("Updating field in {0}", appName)
          : t("Updating field")
        break
      case "select_text":
        verb = appName ? t("Selected text in {0}", appName) : t("Selected text")
        activeVerb = appName
          ? t("Selecting text in {0}", appName)
          : t("Selecting text")
        break
      case "perform_action":
        verb = appName
          ? t("Interacted with {0}", appName)
          : t("Performed UI action")
        activeVerb = appName
          ? t("Interacting with {0}", appName)
          : t("Performing UI action")
        break
      case "invoke_menu": {
        verb = appName ? t("Used menu in {0}", appName) : t("Used menu")
        activeVerb = appName
          ? t("Using menu in {0}", appName)
          : t("Using menu")
        const path = Array.isArray(args?.path)
          ? args.path.filter((value): value is string => typeof value === "string")
          : []
        if (path.length > 0) subject = truncateLine(path.join(" → "), 80)
        break
      }
      case "sequence":
        verb = appName
          ? t("Performed actions in {0}", appName)
          : t("Performed desktop actions")
        activeVerb = appName
          ? t("Performing actions in {0}", appName)
          : t("Performing desktop actions")
        break
      default:
        verb = appName ? t("Used {0}", appName) : t("Used computer")
        activeVerb = appName ? t("Using {0}", appName) : t("Using computer")
    }
  } else if (execution.tool === "app") {
    switch (action) {
      case "launch":
        verb = appName ? t("Opened {0}", appName) : t("Opened app")
        activeVerb = appName ? t("Opening {0}", appName) : t("Opening app")
        break
      case "window":
        verb = appName
          ? t("Adjusted {0} window", appName)
          : t("Adjusted window")
        activeVerb = appName
          ? t("Adjusting {0} window", appName)
          : t("Adjusting window")
        break
      case "clipboard":
        verb = t("Accessed clipboard")
        activeVerb = t("Accessing clipboard")
        break
      case "isolation":
        verb = appName
          ? t("Managed isolated window for {0}", appName)
          : t("Managed isolated display")
        activeVerb = appName
          ? t("Managing isolated window for {0}", appName)
          : t("Managing isolated display")
        break
      default:
        verb = appName ? t("Managed {0}", appName) : t("Managed app")
        activeVerb = appName ? t("Managing {0}", appName) : t("Managing app")
    }
  } else {
    verb = appName ? t("Used {0}", appName) : t("Used computer")
    activeVerb = appName ? t("Using {0}", appName) : t("Using computer")
  }

  return {
    icon: "monitor",
    verb,
    activeVerb,
    subject,
    subjectTone,
    meta: [],
    ...(detail === undefined ? {} : { detail }),
  }
}

function presentDynamicToolCall(
  entry: ToolEntry,
  execution: ExecutionOf<"dynamic_tool_call">,
  t: Translate,
): ToolPresentation {
  const known = presentKnownNamedTool(entry, execution.name, execution.input, t)
  if (known !== undefined) return known
  return presentUnknown(entry, execution)
}

function presentKnownNamedTool(
  entry: ToolEntry,
  rawName: string,
  rawInput: unknown,
  t: Translate,
): ToolPresentation | undefined {
  const name = rawName.trim().toLowerCase()
  const input = recordOf(rawInput)
  const output = recordOf(entry.output)
  const textDetail =
    entry.resultText === undefined
      ? {}
      : { detail: { kind: "text" as const, text: entry.resultText } }

  switch (name) {
    case "skill": {
      const skillName =
        nonEmptyString(input?.name) ??
        nonEmptyString(input?.skill) ??
        nonEmptyString(output?.name)
      const path = nonEmptyString(output?.path) ?? nonEmptyString(input?.path)
      const subject =
        skillName ??
        (path === undefined
          ? ""
          : (path.split(/[\\/]/).filter(Boolean).at(-1) ?? path))
      const truncated = output?.truncated === true
      return {
        icon: "skill",
        verb: t("Load skill"),
        activeVerb: t("Loading skill"),
        subject: truncateLine(subject, 100),
        subjectTone: "code",
        meta: truncated ? [t("partial")] : [],
        ...(truncated ? { hasNotice: true } : {}),
        ...(path !== undefined && !/^[a-z][a-z0-9+.-]*:\/\//iu.test(path)
          ? { target: { kind: "file" as const, path } }
          : {}),
        ...textDetail,
      }
    }
    case "view_image": {
      const path =
        nonEmptyString(output?.path) ??
        nonEmptyString(input?.path) ??
        nonEmptyString(input?.file_path) ??
        ""
      const detailMode = nonEmptyString(input?.detail)
      return {
        icon: "image",
        verb: t("View image"),
        activeVerb: t("Viewing image"),
        subject: path,
        subjectTone: "code",
        meta: detailMode === "original" ? [t("original")] : [],
        ...(path ? { target: { kind: "file" as const, path } } : {}),
        ...textDetail,
      }
    }
    case "read_document": {
      const path =
        nonEmptyString(output?.path) ??
        nonEmptyString(input?.path) ??
        nonEmptyString(input?.file_path) ??
        ""
      const pages = nonEmptyString(input?.pages)
      return {
        icon: "file_read",
        verb: t("Read document"),
        activeVerb: t("Reading document"),
        subject: path,
        subjectTone: "code",
        meta: pages === undefined ? [] : [t("pages {0}", pages)],
        ...(path ? { target: { kind: "file" as const, path } } : {}),
        ...textDetail,
      }
    }
    case "write_stdin": {
      const chars = stringOf(input?.chars)
      const trimmedChars = chars?.trim()
      const sessionId = numberOf(input?.session_id)
      const sending = trimmedChars !== undefined && trimmedChars.length > 0
      return {
        icon: "terminal",
        verb: t(sending ? "Send input" : "Wait for command"),
        activeVerb: t(sending ? "Sending input" : "Waiting for command"),
        subject: sending
          ? truncateLine(trimmedChars, 96)
          : sessionId === undefined
            ? ""
            : t("session #{0}", sessionId),
        subjectTone: sending ? "code" : "text",
        meta:
          sending && sessionId !== undefined
            ? [t("session #{0}", sessionId)]
            : [],
        ...textDetail,
      }
    }
    case "run_script": {
      const code = stringOf(input?.code)
      const preview = code === undefined ? "" : firstCodeLine(code)
      return {
        icon: "code",
        verb: t("Run script"),
        activeVerb: t("Running script"),
        subject: preview,
        subjectTone: "code",
        meta: [],
        ...textDetail,
      }
    }
    case "tool_search": {
      const query = nonEmptyString(input?.query)
      const tools = Array.isArray(output?.tools) ? output.tools : undefined
      return {
        icon: "search",
        verb: t("Search tools"),
        activeVerb: t("Searching tools"),
        subject: query === undefined ? "" : `“${truncateLine(query, 96)}”`,
        subjectTone: "text",
        meta:
          tools === undefined
            ? []
            : [t(tools.length === 1 ? "{0} tool" : "{0} tools", tools.length)],
        ...textDetail,
      }
    }
    case "list_models": {
      const engine = nonEmptyString(input?.engine)
      return {
        icon: "thread",
        verb: t("List models"),
        activeVerb: t("Listing models"),
        subject: engine ?? "",
        subjectTone: "code",
        meta: [],
        ...textDetail,
      }
    }
    case "create_thread": {
      const title = nonEmptyString(input?.title)
      const message = nonEmptyString(input?.message)
      const model = nonEmptyString(input?.model)
      const engine = nonEmptyString(input?.engine)
      const threadId = nonEmptyString(output?.threadId)
      return {
        icon: "thread",
        verb: t("Create thread"),
        activeVerb: t("Creating thread"),
        subject: truncateLine(title ?? message ?? "", 96),
        subjectTone: "text",
        meta: [model ?? engine].filter(isString),
        ...(threadId === undefined
          ? {}
          : { target: { kind: "session" as const, sessionId: threadId } }),
        ...textDetail,
      }
    }
    case "list_threads": {
      const searchTerm = nonEmptyString(input?.search_term)
      return {
        icon: "thread",
        verb: t("List threads"),
        activeVerb: t("Listing threads"),
        subject:
          searchTerm === undefined ? "" : `“${truncateLine(searchTerm, 96)}”`,
        subjectTone: "text",
        meta: [],
        ...textDetail,
      }
    }
    case "read_thread": {
      const searchTerm = nonEmptyString(input?.search_term)
      const threadId = nonEmptyString(input?.thread_id)
      return {
        icon: "thread",
        verb: t("Read thread"),
        activeVerb: t("Reading thread"),
        subject:
          searchTerm !== undefined
            ? `“${truncateLine(searchTerm, 96)}”`
            : (threadId ?? ""),
        subjectTone: searchTerm !== undefined ? "text" : "code",
        meta:
          searchTerm !== undefined && threadId !== undefined ? [threadId] : [],
        ...textDetail,
      }
    }
    case "send_message_to_thread": {
      const message = nonEmptyString(input?.message)
      const threadId = nonEmptyString(input?.thread_id)
      return {
        icon: "thread",
        verb: t("Message thread"),
        activeVerb: t("Messaging thread"),
        subject: truncateLine(message ?? threadId ?? "", 96),
        subjectTone: message === undefined ? "code" : "text",
        meta: [],
        ...(threadId === undefined
          ? {}
          : { target: { kind: "session" as const, sessionId: threadId } }),
        ...textDetail,
      }
    }
    case "wait_threads": {
      const count = Array.isArray(input?.requests) ? input.requests.length : 0
      return {
        icon: "thread",
        verb: t("Wait for threads"),
        activeVerb: t("Waiting for threads"),
        subject:
          count > 0
            ? t(count === 1 ? "{0} thread" : "{0} threads", count)
            : "",
        subjectTone: "text",
        meta: [],
        ...textDetail,
      }
    }
    case "request_user_input_async": {
      const questions = Array.isArray(input?.questions) ? input.questions : []
      const firstTitle = nonEmptyString(recordOf(questions[0])?.title)
      return {
        icon: "thread",
        verb: t("Ask user"),
        activeVerb: t("Asking user"),
        subject: firstTitle === undefined ? "" : truncateLine(firstTitle, 96),
        subjectTone: "text",
        meta: [],
        ...textDetail,
      }
    }
    default:
      return undefined
  }
}

function presentUnknown(
  entry: ToolEntry,
  execution: ExecutionOf<"dynamic_tool_call">,
): ToolPresentation {
  const title = nonEmptyString(entry.title)
  const rawName = execution.name
  const useTitleAsSubject =
    title !== undefined && title.trim() !== rawName.trim()
  const verb = formatToolVerb(rawName)
  const subject = useTitleAsSubject
    ? truncateLine(title, 120)
    : summarizeDynamicInput(execution.input)
  return {
    icon: "tool",
    verb,
    activeVerb: `${verb}…`,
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
    nonEmptyString(value?.description) ??
    nonEmptyString(value?.title) ??
    nonEmptyString(value?.name) ??
    nonEmptyString(value?.path) ??
    nonEmptyString(value?.file_path) ??
    nonEmptyString(value?.filePath) ??
    nonEmptyString(value?.url) ??
    nonEmptyString(value?.uri) ??
    nonEmptyString(value?.query) ??
    nonEmptyString(value?.q) ??
    nonEmptyString(value?.pattern) ??
    nonEmptyString(value?.message)
  return subject === undefined ? "" : truncateLine(subject, 120)
}

function firstCodeLine(code: string): string {
  const line = code
    .split("\n")
    .map((part) => part.trim())
    .find((part) => part.length > 0 && !part.startsWith("//"))
  return line === undefined ? "" : truncateLine(line, 96)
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

function formatToolVerb(value: string): string {
  // Preserve human-readable ACP titles verbatim; only humanize identifier names.
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) return value
  return humanize(value)
}

function humanize(value: string): string {
  const words = value.replace(/[_-]+/g, " ").trim()
  if (words.length === 0) return value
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

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined
}

function numberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function isString(value: string | undefined): value is string {
  return value !== undefined
}
