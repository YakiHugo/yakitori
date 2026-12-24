import type { AcpEngineSettings } from "../protocol/engine.ts"
import { ConfigurationError } from "./config-errors.ts"

export type AcpEngineConfiguration = AcpEngineSettings &
  Readonly<{ id: string }>

function record(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  )
}

export function parseAcpEngineSettings(
  id: string,
  value: unknown,
): AcpEngineSettings {
  const keyPath = `engines.${id}`
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id))
    throw new ConfigurationError(
      "ACP engine id must be a nonempty identifier.",
      { keyPath },
    )
  if (["yakitori", "constructor", "prototype"].includes(id))
    throw new ConfigurationError(`Duplicate or reserved engine id: ${id}`, {
      keyPath,
    })
  if (!record(value))
    throw new ConfigurationError(`${keyPath} must be a table.`, { keyPath })
  for (const key of Object.keys(value)) {
    if (
      ![
        "label",
        "command",
        "args",
        "env",
        "enabled",
        "protocol",
        "computer",
      ].includes(key)
    ) {
      throw new ConfigurationError(
        `Unknown ACP engine configuration field: ${key}`,
        { keyPath: `${keyPath}.${key}` },
      )
    }
  }
  const { label, command, args, env, enabled, protocol, computer } = value
  if (
    computer !== undefined &&
    computer !== "auto" &&
    computer !== "always" &&
    computer !== "off"
  )
    throw new ConfigurationError("Computer use must be auto, always or off.", {
      keyPath: `${keyPath}.computer`,
    })
  if (
    protocol !== undefined &&
    protocol !== "codex-app-server" &&
    protocol !== "claude-stream-json" &&
    protocol !== "opencode-http" &&
    protocol !== "pi-rpc"
  )
    throw new ConfigurationError(`Unsupported engine protocol at ${keyPath}.`, {
      keyPath: `${keyPath}.protocol`,
    })
  if (typeof label !== "string" || !label.trim())
    throw new ConfigurationError(
      `${keyPath}.label must be a nonempty string.`,
      { keyPath: `${keyPath}.label` },
    )
  if (typeof command !== "string" || !command.trim() || command.includes("\0"))
    throw new ConfigurationError(
      `${keyPath}.command must name an executable.`,
      { keyPath: `${keyPath}.command` },
    )
  if (
    args !== undefined &&
    (!Array.isArray(args) ||
      !args.every(
        (arg: unknown): arg is string =>
          typeof arg === "string" && !arg.includes("\0"),
      ))
  )
    throw new ConfigurationError(
      `${keyPath}.args must be an array of strings.`,
      { keyPath: `${keyPath}.args` },
    )
  if (enabled !== undefined && typeof enabled !== "boolean")
    throw new ConfigurationError(`${keyPath}.enabled must be a boolean.`, {
      keyPath: `${keyPath}.enabled`,
    })
  if (
    env !== undefined &&
    (!record(env) ||
      Object.entries(env).some(
        ([key, val]) =>
          !key ||
          /[=\0]/.test(key) ||
          typeof val !== "string" ||
          val.includes("\0"),
      ))
  )
    throw new ConfigurationError(
      `${keyPath}.env must contain valid environment variable names and string values.`,
      { keyPath: `${keyPath}.env` },
    )
  return {
    label,
    command,
    ...(computer === undefined ? {} : { computer }),
    ...(protocol === undefined ? {} : { protocol }),
    ...(args === undefined ? {} : { args }),
    ...(enabled === undefined ? {} : { enabled }),
    ...(env === undefined ? {} : { env: env as Record<string, string> }),
  }
}

export function enginesFromConfig(
  value: unknown,
): Readonly<Record<string, AcpEngineSettings>> | undefined {
  if (value === undefined) return undefined
  if (!record(value))
    throw new ConfigurationError("engines must be a table.", {
      keyPath: "engines",
    })
  return Object.fromEntries(
    Object.entries(value).map(([id, entry]) => [
      id,
      parseAcpEngineSettings(id, entry),
    ]),
  )
}

// Overrides use an array with explicit IDs so duplicate entries can be diagnosed.
export function readAcpEngineConfiguration(
  value: unknown,
): readonly AcpEngineConfiguration[] {
  if (value === undefined) return []
  const parsed: unknown = typeof value === "string" ? JSON.parse(value) : value
  if (!Array.isArray(parsed))
    throw new ConfigurationError("ACP engines must be an array.")
  const ids = new Set<string>()
  return parsed.map((entry: unknown) => {
    if (!record(entry) || typeof entry.id !== "string")
      throw new ConfigurationError(
        "Each ACP engine must be a configuration object with an id.",
      )
    const { id, ...settings } = entry
    if (ids.has(id))
      throw new ConfigurationError(`Duplicate or reserved engine id: ${id}`)
    ids.add(id)
    return { id, ...parseAcpEngineSettings(id, settings) }
  })
}
