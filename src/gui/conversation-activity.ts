import { isComputerToolEntry as isComputerEntry } from "./computer-activity.ts"
import { type ExecutionEntry, executionEntryKey } from "../shared/execution-view.ts"
import { type Message, type Translate, translators } from "./i18n/messages.ts"

type ToolEntry = Extract<ExecutionEntry, { kind: "tool" }>
type HostedToolEntry = Extract<ExecutionEntry, { kind: "hosted_tool" }>
export type ActivityActionEntry = ToolEntry | HostedToolEntry

const threadCollaborationToolNames = new Set([
  "list_models",
  "create_thread",
  "list_threads",
  "read_thread",
  "send_message_to_thread",
  "wait_threads",
])

const mcpResourceReadTools = new Set([
  "read_resource",
  "list_resources",
  "list_resource_templates",
])

export function isComputerToolEntry(entry: ExecutionEntry): boolean {
  return isComputerEntry(entry)
}
export type ActivityBatchEntry = Extract<
  ExecutionEntry,
  { kind: "reasoning" | "tool" | "hosted_tool" }
>

export type ComputerBatch = readonly [
  ToolEntry,
  ...Extract<ActivityBatchEntry, { kind: "tool" | "reasoning" }>[],
]

export function isComputerOnlyBatch(
  entries: readonly ActivityBatchEntry[],
): entries is ComputerBatch {
  return (
    entries[0]?.kind === "tool" &&
    entries.every(
      (entry) =>
        entry.kind === "reasoning" ||
        (entry.kind === "tool" &&
          entry.state !== "skipped" &&
          isComputerEntry(entry)),
    )
  )
}

export function rawReasoningPreview(
  entry: ActivityBatchEntry,
): string | undefined {
  if (
    entry.kind !== "reasoning" ||
    entry.status !== "streaming" ||
    (entry.format !== undefined && entry.format !== "raw") ||
    !entry.text.trim()
  )
    return undefined
  return entry.text.length > 360 ? `…${entry.text.slice(-360)}` : entry.text
}

export type ConversationActivity =
  | Readonly<{ kind: "entry"; entry: ExecutionEntry }>
  | Readonly<{
      kind: "batch"
      id: string
      entries: readonly [ActivityBatchEntry, ...ActivityBatchEntry[]]
    }>

// A model request is a transport boundary. Reader-visible prose, interactions
// and collaboration records delimit activity; raw reasoning stays inside it.
export function groupConversationActivity(
  entries: readonly ExecutionEntry[],
): readonly ConversationActivity[] {
  const activity: ConversationActivity[] = []
  let batch: ActivityBatchEntry[] = []
  const flushBatch = () => {
    const [first, ...rest] = batch
    if (first !== undefined)
      activity.push({
        kind: "batch",
        id: executionEntryKey(first),
        entries: [first, ...rest],
      })
    batch = []
  }
  for (const entry of entries) {
    if (
      entry.kind === "reasoning" ||
      entry.kind === "hosted_tool" ||
      (entry.kind === "tool" &&
        entry.execution.type !== "collaboration_tool_call" &&
        entry.execution.name !== "request_user_input_async")
    ) {
      const nextComputer = isComputerToolEntry(entry)
      const currentComputer =
        batch.length > 0 &&
        batch[0] !== undefined &&
        isComputerToolEntry(batch[0])
      // Model deliberation belongs to the same sequence of window actions.
      // Keep it in the disclosure, in order, without counting it as input.
      if (
        batch.length > 0 &&
        entry.kind !== "reasoning" &&
        nextComputer !== currentComputer
      )
        flushBatch()
      batch.push(entry)
      continue
    }
    flushBatch()
    activity.push({ kind: "entry", entry })
  }
  flushBatch()
  return activity
}

type BatchActionCategory =
  | "skipped"
  | "read"
  | "search"
  | "edit"
  | "command"
  | "web_search"
  | "x_search"
  | "web_fetch"
  | "computer_action"
  | "skill"
  | "thread"
  | "collaboration"
  | "image"
  | "tool"

const batchCategoryLabels: Readonly<
  Record<BatchActionCategory, readonly [Message, Message]>
> = {
  skipped: ["{0} skipped", "{0} skipped"],
  read: ["{0} read", "{0} reads"],
  search: ["{0} search", "{0} searches"],
  edit: ["{0} edit", "{0} edits"],
  command: ["{0} command", "{0} commands"],
  web_search: ["{0} web search", "{0} web searches"],
  x_search: ["{0} X search", "{0} X searches"],
  web_fetch: ["{0} page fetch", "{0} page fetches"],
  computer_action: ["{0} computer action", "{0} computer actions"],
  skill: ["{0} skill", "{0} skills"],
  thread: ["{0} thread action", "{0} thread actions"],
  collaboration: ["{0} collaboration call", "{0} collaboration calls"],
  image: ["{0} image", "{0} images"],
  tool: ["{0} tool call", "{0} tool calls"],
}

function batchCategoryOf(entry: ActivityActionEntry): BatchActionCategory {
  if (entry.kind === "hosted_tool") {
    switch (entry.tool.kind) {
      case "web_search":
        return "web_search"
      case "web_fetch":
        return "web_fetch"
      case "file_search":
      case "lookup":
        return "search"
      case "code_execution":
        return "command"
      case "image_generation":
        return "image"
      case "mcp":
        return "tool"
    }
  }
  if (entry.state === "skipped") return "skipped"
  if (isComputerToolEntry(entry)) return "computer_action"
  switch (entry.execution.type) {
    case "file_read":
      return "read"
    case "file_search":
      return "search"
    case "file_change":
      return "edit"
    case "command_execution":
      return "command"
    case "web_search":
      return entry.execution.name === "x_search" ? "x_search" : "web_search"
    case "web_fetch":
      return "web_fetch"
    case "collaboration_tool_call":
      return "collaboration"
    case "visualization":
      return "tool"
    case "mcp_tool_call":
      if (
        entry.execution.server === "yakitori" &&
        threadCollaborationToolNames.has(entry.execution.tool)
      ) {
        return "thread"
      }
      if (mcpResourceReadTools.has(entry.execution.tool)) return "read"
      return "tool"
    case "dynamic_tool_call":
      return dynamicToolCategory(entry.execution.name)
  }
}

function dynamicToolCategory(name: string): BatchActionCategory {
  const normalized = name.trim().toLowerCase()
  if (normalized === "skill") return "skill"
  if (normalized === "view_image" || normalized === "read_document")
    return "read"
  if (normalized === "write_stdin" || normalized === "run_script")
    return "command"
  if (normalized === "tool_search") return "search"
  if (threadCollaborationToolNames.has(normalized)) return "thread"
  return "tool"
}

export function summarizeToolBatch(
  entries: readonly ActivityActionEntry[],
  t: Translate = translators.en,
): string {
  const counts = new Map<BatchActionCategory, number>()
  for (const entry of entries) {
    const category = batchCategoryOf(entry)
    counts.set(category, (counts.get(category) ?? 0) + 1)
  }
  // Counts describe calls, not distinct paths: rereading a file is still a
  // separate action whose result must remain available in chronological order.
  return [...counts]
    .map(([category, count]) => {
      const [singular, plural] = batchCategoryLabels[category]
      return t(count === 1 ? singular : plural, count)
    })
    .join(" · ")
}
