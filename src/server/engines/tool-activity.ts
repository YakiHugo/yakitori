import type { FileChange } from "../../protocol/events.ts"
import { isJsonValue } from "../../protocol/json.ts"
import type { EngineEvent } from "./engine.ts"

export type EngineToolActivity = Readonly<{
  name?: string
  title?: string
  kind?: "execute" | "edit" | "read" | "search" | "fetch" | "other"
  input?: unknown
  output?: unknown
  changes?: readonly FileChange[]
}>

function toolKind(name: string) {
  switch (name.toLowerCase()) {
    case "bash":
    case "shell":
      return "execute"
    case "read":
    case "read_file":
      return "read"
    case "edit":
    case "multiedit":
    case "write":
    case "apply_patch":
      return "edit"
    case "glob":
    case "grep":
    case "find":
    case "websearch":
      return "search"
    case "webfetch":
      return "fetch"
    default:
      return "other"
  }
}

function outputText(output: unknown) {
  if (typeof output === "string") return output
  if (!Array.isArray(output)) return undefined
  return output
    .flatMap((block: unknown) =>
      block &&
      typeof block === "object" &&
      "type" in block &&
      block.type === "text" &&
      "text" in block &&
      typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("\n")
}

// An approval can precede the first update. Give it the same identity and
// input without assigning a status.
export function toolCall(
  turnId: string,
  key: string,
  {
    name,
    title = name,
    input,
    kind = name ? toolKind(name) : undefined,
  }: EngineToolActivity,
) {
  return {
    toolCallId: `${turnId}:${key}`,
    ...(name && { name }),
    ...(title && { title }),
    ...(kind && { kind }),
    ...(isJsonValue(input) && { rawInput: input }),
  }
}

// Keep updates sparse: result-only events must not erase the initial input.
export function toolActivityEvent(
  turnId: string,
  key: string,
  started: boolean,
  status: "in_progress" | "completed" | "failed",
  activity: EngineToolActivity,
): Extract<EngineEvent, { type: "session.update" }> {
  const { output, changes } = activity
  const text = outputText(output)
  return {
    type: "session.update",
    turnId,
    update: {
      sessionUpdate: started ? "tool_call_update" : "tool_call",
      ...toolCall(turnId, key, activity),
      status,
      ...(changes?.length && {
        locations: changes.map(({ path }) => ({ path })),
        fileChanges: changes,
      }),
      ...(text && {
        content: [{ type: "content", content: { type: "text", text } }],
      }),
    },
  }
}
