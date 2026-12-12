import type { Message, Translate } from "./i18n/messages.ts"

const actions = new Map<string, { title: Message; reason: Message }>([
  [
    "command_execution",
    {
      title: "Command execution",
      reason:
        "Runs as the current user with access to files, processes, environment variables and the network.",
    },
  ],
  [
    "file_change",
    {
      title: "File change",
      reason: "Changes files with the host user’s permissions.",
    },
  ],
  [
    "network_fetch",
    { title: "Network fetch", reason: "Sends a request to the specified URL." },
  ],
  [
    "browser_action",
    { title: "Browser action", reason: "Operates a managed browser tab." },
  ],
  [
    "browser_file_upload",
    {
      title: "Browser file upload",
      reason: "Lets the page read the selected local files.",
    },
  ],
  [
    "computer_control",
    {
      title: "Computer control",
      reason: "Can control local apps, send input, and access the clipboard.",
    },
  ],
  [
    "model_source_change",
    {
      title: "Model source",
      reason:
        "Changes a model connection or uses credentials to contact a model source.",
    },
  ],
  [
    "mcp_tool",
    {
      title: "MCP tool",
      reason: "Calls an MCP tool that may change external state.",
    },
  ],
])

export function permissionPresentation(
  action: string,
  t: Translate,
): {
  title: string
  defaultReason?: string
} {
  const known = actions.get(action)
  return known
    ? { title: t(known.title), defaultReason: t(known.reason) }
    : { title: action }
}
