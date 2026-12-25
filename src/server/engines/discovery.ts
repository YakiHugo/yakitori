import { access, constants, realpath, stat } from "node:fs/promises"
import { basename, delimiter, isAbsolute, join } from "node:path"
import type {
  AcpEngineSettings,
  DirectEngineProtocol,
  EngineDiscovery,
  InstalledEngine,
  LocalEngineCandidate,
} from "../../protocol/engine.ts"
import type { UserShellEnv } from "../../runtime/user-shell-env.ts"

export type EngineTemplate = Pick<
  LocalEngineCandidate,
  "templateId" | "label" | "command" | "args" | "guideUrl"
> &
  Readonly<{
    registryId: string
    npm?: string
    direct?: Readonly<{
      protocol: DirectEngineProtocol
      command: string
      args: readonly string[]
    }>
  }>

// Local entry points only, not the ACP Registry's package runner commands.
// An adapter can be installed independently of the corresponding CLI.
export const engineTemplates: readonly EngineTemplate[] = [
  {
    templateId: "antigravity",
    registryId: "antigravity-acp",
    label: "Antigravity",
    command: "agy",
    args: ["acp"],
    guideUrl: "https://antigravity.google/download",
  },
  {
    templateId: "cursor",
    registryId: "cursor",
    label: "Cursor",
    command: "cursor-agent",
    args: ["acp"],
    guideUrl: "https://cursor.com/cli",
  },
  {
    templateId: "gemini",
    registryId: "gemini",
    npm: "@google/gemini-cli",
    label: "Gemini CLI",
    command: "gemini",
    args: ["--acp"],
    guideUrl: "https://geminicli.com/docs/get-started/installation/",
  },
  {
    templateId: "grok",
    registryId: "grok-build",
    label: "Grok Build",
    command: "grok",
    args: ["agent", "stdio"],
    guideUrl: "https://x.ai/cli",
  },
  {
    templateId: "opencode",
    registryId: "opencode",
    label: "OpenCode",
    command: "opencode",
    args: ["acp"],
    direct: {
      protocol: "opencode-http",
      command: "opencode",
      args: ["serve", "--hostname", "127.0.0.1", "--port", "0", "--mdns=false"],
    },
    guideUrl: "https://opencode.ai/docs/",
  },
  {
    templateId: "claude-code",
    registryId: "claude-acp",
    npm: "@agentclientprotocol/claude-agent-acp",
    label: "Claude Code",
    direct: {
      protocol: "claude-stream-json",
      command: "claude",
      args: [
        "-p",
        "--verbose",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--include-partial-messages",
        "--permission-prompt-tool",
        "stdio",
      ],
    },
    command: "claude-agent-acp",
    args: [],
    guideUrl: "https://code.claude.com/docs/en/setup",
  },
  {
    templateId: "codex",
    registryId: "codex-acp",
    npm: "@agentclientprotocol/codex-acp",
    label: "Codex",
    direct: {
      protocol: "codex-app-server",
      command: "codex",
      args: ["app-server"],
    },
    command: "codex-acp",
    args: [],
    guideUrl: "https://developers.openai.com/codex/app-server/",
  },
  {
    templateId: "pi",
    registryId: "pi-acp",
    npm: "pi-acp",
    label: "Pi",
    direct: { protocol: "pi-rpc", command: "pi", args: ["--mode", "rpc"] },
    command: "pi-acp",
    args: [],
    guideUrl: "https://pi.dev/",
  },
]

// Only pair stock launchers. Extra arguments or an environment can select a
// different account, profile or tool policy and must stay independently usable.
export function standardTemplate(settings: AcpEngineSettings) {
  if (Object.keys(settings.env ?? {}).length) return
  return engineTemplates.find((template) => {
    if (!template.direct) return false
    if (settings.protocol && settings.protocol !== template.direct.protocol)
      return false
    const { command, args } = settings.protocol ? template.direct : template
    const actual = settings.args ?? (settings.protocol ? args : [])
    return (
      basename(settings.command) === command &&
      actual.length === args.length &&
      args.every((arg, index) => actual[index] === arg)
    )
  })
}

export async function findExecutable(
  directories: readonly string[],
  command: string,
) {
  for (const directory of directories) {
    const path = join(directory, command)
    try {
      if (!(await stat(path)).isFile()) continue
      await access(path, constants.X_OK)
      // Cursor and Grok both install an `agent` alias. Never probe a generic
      // `agent` or the `cursor` editor launcher to guess which product it is.
      if (command === "agent") {
        const target = await realpath(path)
        if (basename(target) !== "cursor-agent") continue
        return target
      }
      return path
    } catch (cause) {
      if (
        !(cause instanceof Error && "code" in cause) ||
        !["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(
          String(cause.code),
        )
      )
        throw cause
    }
  }
}

export async function scanLocalEngines(
  shell: UserShellEnv,
  cwd: string,
  refresh: boolean,
) {
  const { path, shellUnavailable } = shell.discoveryPath
    ? await shell.discoveryPath(refresh)
    : {
        shellUnavailable: (await shell.probe()) === "unavailable",
        path: (await shell.commandEnvironment(cwd)).env.PATH ?? "",
      }
  // Ignore relative entries: changing projects must not change which program
  // a user is offered. Preserve the selected absolute path, including shims.
  const directories = [...new Set(path.split(delimiter).filter(isAbsolute))]
  const found = await Promise.all(
    engineTemplates.map(async (template) => {
      const { command, direct, templateId } = template
      const executable =
        (await findExecutable(directories, command)) ??
        (templateId === "cursor"
          ? await findExecutable(directories, "agent")
          : undefined)
      const cli =
        direct &&
        (direct.command === command
          ? executable
          : await findExecutable(directories, direct.command))
      return { template, executable, cli }
    }),
  )

  // Reconcile against live entries, not the configuration at scan time. Even
  // a history-only ID must not silently acquire a different execution owner.
  return (
    entries: ReadonlyMap<string, { settings: AcpEngineSettings | undefined }>,
    installed: readonly InstalledEngine[],
  ): EngineDiscovery => {
    const configured = [...entries].flatMap(([id, { settings }]) =>
      settings ? [{ id, settings }] : [],
    )
    const candidates: LocalEngineCandidate[] = []
    for (const { template, executable, cli } of found) {
      const { templateId, label, command, args, guideUrl, direct } = template
      const managed = installed.find((item) => item.templateId === templateId)
      const acp = managed?.executable ?? executable
      const native = direct?.command === command ? acp : cli
      let suggestedId = templateId
      for (let suffix = 2; entries.has(suggestedId); suffix++)
        suggestedId = `${templateId}-${suffix}`
      const product = { templateId, suggestedId, label, guideUrl }
      if (direct) {
        if (
          configured.some(
            ({ settings }) =>
              settings.protocol && standardTemplate(settings) === template,
          )
        )
          continue
        const existing = configured.find(
          ({ settings }) =>
            !settings.protocol && standardTemplate(settings) === template,
        )
        if (existing?.settings.enabled === false) continue
        if (native) {
          candidates.push({
            ...product,
            ...direct,
            executable: native,
            ...(existing
              ? { upgradeFrom: existing.id }
              : acp && { fallback: { executable: acp, args } }),
          })
          continue
        }
        if (existing) continue
      }
      if (
        managed
          ? managed.usage
          : configured.some(
              ({ settings }) =>
                !settings.protocol &&
                basename(settings.command) === command &&
                args.every((arg) => settings.args?.includes(arg)),
            )
      )
        continue
      candidates.push({
        ...product,
        command,
        args,
        ...(acp && { executable: acp }),
      })
    }
    return { candidates, shellUnavailable, installed }
  }
}
