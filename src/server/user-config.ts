import type { ModelSettingsConfiguration } from "../protocol/providers.ts"
import type { AcpEngineSettings } from "../protocol/engine.ts"
import { enginesFromConfig } from "./engine-configuration.ts"
import { modelSettingsFromConfig } from "./model-settings.ts"
import type { ConfigurationSnapshot as WireConfigurationSnapshot } from "../protocol/configuration.ts"
export type ConfigurationSnapshot = WireConfigurationSnapshot<UserConfiguration>

import {
  type AgentConfiguration,
  type ApplicationConfiguration,
  type ConfigFileSnapshot,
  type ConfigLayerSource,
  type ConfigOrigin,
  type McpSettingsEntry,
  type WebSearchConfiguration,
  type WebSearchProviderId,
  webSearchProviders,
  xSearchModels,
} from "../protocol/configuration.ts"
import type { MemoryConfiguration } from "../protocol/memory.ts"
import { isUsageSourceId } from "../protocol/usage.ts"
import {
  defaultPreferences,
  isAppearance,
  isComputerPictureSize,
  isDictationBackend,
  isDictationLocale,
  isNotificationMode,
  isPreferenceLanguage,
  isQuitConfirmation,
  isQuitShortcut,
  isSendShortcut,
  normalizePreferences,
  preferencesToToml,
  type Preferences,
} from "../protocol/preferences.ts"

export type {
  ConfigLayerSnapshot,
  ConfigLayerSource,
  ConfigOrigin,
} from "../protocol/configuration.ts"

import { isUtf8 } from "node:buffer"
import { createHash, randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import {
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { flock } from "fs-ext"
import {
  parse,
  stringify,
  TomlError,
  type TomlTable,
  type TomlTableWithoutBigInt,
  type TomlValue,
  type TomlValueWithoutBigInt,
} from "smol-toml"
import type {
  AutoCompactTokenLimitScope,
  ModelRequestPolicy,
  ModelTransportPolicy,
} from "../kernel/events.ts"
import {
  type HookConfiguration,
  hookDeclarationKey,
  HookEvent,
  type HookHandler,
  hookHandlerHash,
  type HookMatcherGroup,
} from "../runtime/extensions/hooks.ts"
import type {
  ExtensionHookInput,
  ExtensionHookSummary,
  ExtensionHooksListResponse,
  HookTrustStatus,
} from "../protocol/extensions.ts"
import type { McpServerConfig } from "../runtime/extensions/mcp-config.ts"
import { ToolLimitDefaults } from "../runtime/limits.ts"
import { MAX_TIMER_DELAY_MS } from "../runtime/models/model-request.ts"
import type { RolloutBudgetConfig } from "../runtime/rollout-budget.ts"
import type { SkillConfiguration } from "../runtime/extensions/skills.ts"
import type { ShellEnvironmentPolicy } from "../runtime/user-shell-env.ts"
import { ConfigurationError } from "./config-errors.ts"
import { resolveYakitoriHome } from "../kernel/env-file.ts"
import { mcpServersFromConfig } from "./mcp-configuration.ts"
import type { ApiUserModelPreference } from "./protocol.ts"
import {
  providersFromConfig,
  requireProviderId,
  type StoredProviderConfiguration,
} from "./provider-configuration.ts"

export type UserConfigStore = {
  read(): Promise<ApiUserModelPreference | undefined>
  readConfiguration(input?: ConfigReadInput): Promise<UserConfiguration>
  readSnapshot(input?: ConfigReadInput): Promise<ConfigurationSnapshot>
  inspectHooks(input?: ConfigReadInput): Promise<ExtensionHooksListResponse>
  writeHook(input: UserHookWrite): Promise<void>
  readFile(cwd?: string): Promise<ConfigFileSnapshot>
  write(preference: ApiUserModelPreference): Promise<ApiUserModelPreference>
  writeValue(input: ConfigValueWrite): Promise<ConfigurationSnapshot>
  writeFile(input: ConfigFileWrite): Promise<ConfigurationSnapshot>
}

export type ConfigReadInput = Readonly<{ cwd?: string; includeMcp?: boolean }>

type UserHookWrite = Readonly<
  { expectedVersion: string } & (
    | { previous?: ExtensionHookSummary; hook: ExtensionHookInput }
    | { previous: ExtensionHookSummary; hook?: never }
  )
>

export type ConfigValueWrite = Readonly<{
  keyPath: readonly string[]
  value?: unknown
  remove?: boolean
  expectedVersion?: string
  cwd?: string
  project?: Readonly<{ expectedUserVersion: string }>
  projectRoots?: readonly string[]
}>

type ConfigFileWrite = Pick<
  ConfigValueWrite,
  "cwd" | "project" | "projectRoots"
> &
  Readonly<{
    content: string
    expectedVersion: string
  }>

export class ConfigVersionConflictError extends Error {
  constructor() {
    super("Configuration was modified since last read. Fetch it and retry.")
    this.name = "ConfigVersionConflictError"
  }
}

export type ThreadModelDefaults = Readonly<{
  reasoningEffort?: string
}>

export type ThreadDefaultsConfiguration = Readonly<
  Record<string, Readonly<Record<string, ThreadModelDefaults>>>
>

export type UserConfiguration = Readonly<{
  preferences?: Preferences
  memory?: MemoryConfiguration
  agents?: AgentConfiguration
  plugins?: NonNullable<ApplicationConfiguration["plugins"]>
  usage?: NonNullable<ApplicationConfiguration["usage"]>
  engines?: Readonly<Record<string, AcpEngineSettings>>
  threadDefaults?: ThreadDefaultsConfiguration
  models?: ModelSettingsConfiguration
  modelProviders?: Readonly<Record<string, StoredProviderConfiguration>>
  rolloutBudget?: RolloutBudgetConfig
  preference?: ApiUserModelPreference
  baseInstructions?: string
  modelContextWindowTokens?: number
  modelAutoCompactTokenLimit?: number
  modelAutoCompactTokenLimitScope?: AutoCompactTokenLimitScope
  modelTransport?: ModelTransportPolicy
  shellEnvironmentPolicy?: Partial<ShellEnvironmentPolicy>
  mcpServers?: Readonly<Record<string, McpServerConfig>>
  hooks?: HookConfiguration
  skills?: SkillConfiguration
  projectRootMarkers?: readonly string[]
  projectInstructionFilenames?: readonly string[]
}>

export function createUserConfigStore(
  options: Readonly<{
    configPath?: string
    workspaceRoot?: string
  }> = {},
): UserConfigStore & Readonly<{ configPath: string }> {
  const configPath =
    options.configPath ?? join(resolveYakitoriHome(), "config.toml")
  const workspaceRoot = options.workspaceRoot
  let pendingWrite = Promise.resolve()
  const enqueueWrite = <T>(run: () => Promise<T>): Promise<T> => {
    const write = pendingWrite.then(() => withConfigWriteLock(configPath, run))
    pendingWrite = write.then(
      () => undefined,
      () => undefined,
    )
    return write
  }

  return {
    configPath,
    async read() {
      return (await readConfigurationSnapshot(configPath, {})).configuration
        .preference
    },
    async readConfiguration(input = {}) {
      return (
        await readConfigurationSnapshot(configPath, {
          ...input,
          ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
        })
      ).configuration
    },
    async readSnapshot(input = {}) {
      return readConfigurationSnapshot(configPath, {
        ...input,
        ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      })
    },
    async inspectHooks(input = {}) {
      return inspectConfiguredHooks(configPath, {
        ...input,
        ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      })
    },
    writeHook(input) {
      return enqueueWrite(() => writeUserHook(configPath, input))
    },
    async readFile(cwd) {
      if (cwd === undefined) return readEditorFile(configPath)
      const root = await realpath(cwd)
      const path = await projectConfigPath(configPath, root, workspaceRoot)
      const user = await readConfigDocument(configPath)
      const trust = await projectTrustPaths(user?.value ?? {})
      return {
        ...(await readEditorFile(path)),
        userVersion: user?.version ?? fingerprint(""),
        readOnly: projectTrustLevel(root, trust) !== "trusted",
      }
    },
    write(preference) {
      return enqueueWrite(() => writePreference(configPath, preference))
    },
    writeValue(input) {
      return enqueueWrite(() => writeConfig(configPath, input, workspaceRoot))
    },
    writeFile(input) {
      return enqueueWrite(() => writeConfig(configPath, input, workspaceRoot))
    },
  }
}

async function readEditorFile(path: string): Promise<ConfigFileSnapshot> {
  const info = await lstat(path).catch((error) => {
    if (!isMissingFile(error)) throw error
  })
  if (info && (!info.isFile() || info.size > ToolLimitDefaults.fileWriteBytes))
    throw new ConfigurationError(
      "Configuration must be a regular file within the editor size limit.",
      { path },
    )
  if (!info) return { path, content: "", version: fingerprint("") }
  const bytes = await readFile(path)
  if (bytes.includes(0) || !isUtf8(bytes))
    throw new ConfigurationError("Configuration must be UTF-8 text.", { path })
  const content = bytes.toString("utf8")
  return { path, content, version: fingerprint(content) }
}

async function projectConfigPath(
  configPath: string,
  root: string,
  workspaceRoot?: string,
) {
  if (!workspaceRoot || root !== (await realpath(workspaceRoot)))
    throw new ConfigurationError("Project edits require the project root.")
  const path = join(root, ".yakitori", "config.toml")
  if (path === resolve(configPath))
    throw new ConfigurationError(
      "Project and user configuration paths overlap.",
    )
  await checkProjectPath(path)
  return path
}

async function writePreference(
  configPath: string,
  preference: ApiUserModelPreference,
): Promise<ApiUserModelPreference> {
  const document = await readConfigDocument(configPath)
  const value = {
    ...(document?.value ?? {}),
    provider: preference.provider,
    model: preference.model,
    effort: preference.effort,
    speed: preference.speed,
  }
  const candidate = await updatedDocument(configPath, document, value)
  await readConfigurationSnapshot(configPath, {}, candidate)
  await writeAtomically(
    configPath,
    candidate.content,
    document?.version ?? fingerprint(""),
  )
  return preference
}

async function updatedDocument(
  path: string,
  original: ConfigDocument | undefined,
  value: Parameters<typeof stringify>[0],
) {
  // Keep smol-toml authoritative for both validation and the semantic result.
  const expected = parseConfigDocument(path, stringify(value))
  if (!original?.content) return expected
  const providerIds = (doc: ConfigDocument) =>
    Object.keys(doc.value.model_providers ?? {})
  const providerOrderChanged = !isDeepStrictEqual(
    providerIds(original),
    providerIds(expected),
  )
  // For implicit parent tables the patcher inserts new dotted keys at the
  // beginning. Append complete sections instead, preserving file headers and
  // the account order used to route models.
  let source = original.content
  for (const group of ["mcp_servers", "model_providers"]) {
    const previous = original.value[group] ?? {}
    const next = expected.value[group]
    if (!isTomlTable(next) || !isTomlTable(previous)) continue
    const additions = Object.entries(next).filter(
      ([name]) => !Object.hasOwn(previous, name),
    )
    if (!additions.length) continue
    const appended = `${source}\n${stringify({ [group]: Object.fromEntries(additions) })}`
    try {
      const doc = parseConfigDocument(path, appended)
      if (
        isDeepStrictEqual(doc.value, expected.value) &&
        isDeepStrictEqual(providerIds(doc), providerIds(expected))
      )
        return doc
      source = appended
    } catch (cause) {
      // TOML forbids extending an inline table. Patch it in place instead.
      if (!(cause instanceof ConfigurationError && cause.code === "syntax"))
        throw cause
    }
  }
  const { patch } = await import("@decimalturn/toml-patch")
  let content: string
  try {
    content = patch(source, expected.value, {
      updateOrder: providerOrderChanged,
      inlineTableStart: 2,
    })
  } catch (cause) {
    throw new ConfigurationError(
      "Unable to preserve TOML formatting. The file was not changed.",
      { path, cause },
    )
  }
  const candidate = parseConfigDocument(path, content)
  if (!isDeepStrictEqual(candidate.value, expected.value))
    throw new ConfigurationError(
      "TOML edit changed unrelated values. The file was not changed.",
      { path },
    )
  // Preserve the ordered serializer for unsupported structural provider edits.
  if (!isDeepStrictEqual(providerIds(candidate), providerIds(expected))) {
    if (providerOrderChanged) return expected
    throw new ConfigurationError(
      "TOML edit changed provider order. The file was not changed.",
      { path },
    )
  }
  return candidate
}

function validateConfigKey(input: ConfigValueWrite) {
  if (
    input.keyPath.length === 0 ||
    input.keyPath.some(
      (segment) =>
        segment.trim() === "" || unsafeConfigPathSegments.has(segment),
    )
  ) {
    throw new ConfigurationError(
      "Configuration keyPath contains an invalid segment.",
    )
  }
  if (input.cwd !== undefined && input.keyPath[0] === "engines")
    throw new ConfigurationError(
      "Engines must be configured in the user configuration.",
      { keyPath: "engines" },
    )
  if (input.cwd !== undefined && input.keyPath[0] === "plugins")
    throw new ConfigurationError(
      "Plugins must be configured in the user configuration.",
      { keyPath: "plugins" },
    )
  if (input.cwd !== undefined && input.keyPath[0] === "preferences")
    throw new ConfigurationError(
      "Preferences must be configured in the user configuration.",
      { keyPath: "preferences" },
    )
  if (
    input.cwd !== undefined &&
    input.keyPath[0] === "hooks" &&
    input.keyPath[1] === "state"
  )
    throw new ConfigurationError(
      "Hook state must be configured in the user configuration.",
      { keyPath: "hooks.state" },
    )
}

async function writeConfig(
  configPath: string,
  input: ConfigValueWrite | ConfigFileWrite,
  workspaceRoot: string | undefined,
): Promise<ConfigurationSnapshot> {
  if ("keyPath" in input) validateConfigKey(input)
  else if (
    Boolean(input.project) !== (input.cwd !== undefined) ||
    Buffer.byteLength(input.content) > ToolLimitDefaults.fileWriteBytes ||
    !input.content.isWellFormed() ||
    input.content.includes("\0")
  )
    throw new ConfigurationError("Invalid configuration file or scope.")
  let path = configPath
  let user: ConfigDocument | undefined
  if (input.project) {
    if (
      !workspaceRoot ||
      !input.cwd ||
      input.expectedVersion === undefined ||
      ("keyPath" in input &&
        (input.keyPath[0] !== "mcp_servers" || input.keyPath.length !== 2))
    )
      throw new ConfigurationError(
        "Project edits require one MCP server and a version.",
      )
    const root = await realpath(input.cwd)
    path = await projectConfigPath(configPath, root, workspaceRoot)
    user = await readConfigDocument(configPath)
    if (!user || user.version !== input.project.expectedUserVersion)
      throw new ConfigVersionConflictError()
    if (
      projectTrustLevel(root, await projectTrustPaths(user.value)) !== "trusted"
    )
      throw new ConfigurationError("Project is not trusted.")
  }
  let previous: ConfigDocument | undefined
  let version: string
  if ("content" in input) {
    const current = await readEditorFile(path)
    version = current.version
    if (!input.project && current.content) {
      // A malformed file can still be opened and repaired in the editor.
      try {
        previous = parseConfigDocument(path, current.content)
      } catch (cause) {
        if (!(cause instanceof ConfigurationError && cause.code === "syntax"))
          throw cause
      }
    }
  } else {
    previous = await readConfigDocument(path)
    version = previous?.version ?? fingerprint("")
  }
  if (input.expectedVersion !== undefined && input.expectedVersion !== version)
    throw new ConfigVersionConflictError()
  const candidate =
    "content" in input
      ? parseConfigDocument(path, input.content)
      : await editConfigValue(path, previous, input)
  if (!input.project && ("content" in input || input.remove))
    await checkRemovedServers(
      previous?.value,
      candidate.value,
      input.projectRoots,
    )
  // Validate the user layer even when the selected project overrides its values.
  if (!input.project && input.cwd !== undefined)
    await readConfigurationSnapshot(configPath, {}, candidate)
  const snapshot = await readConfigurationSnapshot(
    configPath,
    {
      ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...("keyPath" in input && input.keyPath[0] === "mcp_servers"
        ? { includeMcp: true }
        : {}),
    },
    input.project ? user : candidate,
    input.project ? { path, ...candidate } : undefined,
  )

  await writeAtomically(
    path,
    candidate.content,
    version,
    input.project
      ? async () => {
          await checkProjectPath(path)
          if ((await readConfigDocument(configPath))?.version !== user?.version)
            throw new ConfigVersionConflictError()
        }
      : undefined,
  )
  return snapshot
}

async function editConfigValue(
  path: string,
  document: ConfigDocument | undefined,
  input: ConfigValueWrite,
) {
  const value: TomlTable = { ...document?.value }
  let target = value
  for (const segment of input.keyPath.slice(0, -1)) {
    const current = Object.hasOwn(target, segment) ? target[segment] : undefined
    if (current !== undefined && !isTomlTable(current)) {
      throw new ConfigurationError(
        `Configuration path ${input.keyPath.join(".")} crosses a non-table value.`,
      )
    }
    const next: TomlTable = { ...current }
    target[segment] = next
    target = next
  }
  const leaf = input.keyPath.at(-1)
  if (leaf === undefined) throw new Error("Configuration keyPath is empty.")
  if (input.remove) {
    const removableMcp =
      input.keyPath[0] === "mcp_servers" && input.keyPath.length === 2
    const removableHookState =
      input.keyPath[0] === "hooks" &&
      input.keyPath[1] === "state" &&
      input.keyPath.length === 3
    const removableHookEvent =
      input.keyPath[0] === "hooks" &&
      input.keyPath.length === 2 &&
      Object.values(HookEvent).includes(input.keyPath[1] as HookEvent)
    if (
      !(removableMcp || removableHookState || removableHookEvent) ||
      input.expectedVersion === undefined ||
      input.value !== undefined ||
      !Object.hasOwn(target, leaf)
    )
      throw new ConfigurationError(
        "Removal requires an existing removable entry and its version.",
      )
    delete target[leaf]
  } else target[leaf] = configurationValue(input.value)
  return updatedDocument(path, document, value)
}

async function checkRemovedServers(
  previous: TomlTable | undefined,
  next: TomlTable,
  roots: readonly string[] = [],
) {
  if (!previous || !isTomlTable(previous.mcp_servers)) return
  const remaining = isTomlTable(next.mcp_servers) ? next.mcp_servers : {}
  const removed = Object.keys(previous.mcp_servers).filter(
    (name) => !Object.hasOwn(remaining, name),
  )
  if (!removed.length) return
  const trust = await projectTrustPaths(next)
  for (const root of roots) {
    if (projectTrustLevel(root, trust) !== "trusted") continue
    const localPath = join(root, ".yakitori", "config.toml")
    const servers = (await readConfigDocument(localPath))?.value.mcp_servers
    if (!isTomlTable(servers)) continue
    for (const leaf of removed) {
      if (!Object.hasOwn(servers, leaf)) continue
      const entry = servers[leaf]
      if (
        isTomlTable(entry) &&
        entry.command === undefined &&
        entry.url === undefined
      )
        throw new ConfigurationError(
          `Restore inheritance for ${leaf} in ${localPath} before deleting the global server.`,
          { code: "dependent_override", path: localPath },
        )
    }
  }
}

async function checkProjectPath(path: string) {
  for (const item of [dirname(path), path]) {
    const stats = await lstat(item).catch((error) => {
      if (!isMissingFile(error)) throw error
    })
    if (stats && !(item === path ? stats.isFile() : stats.isDirectory()))
      throw new ConfigurationError(
        "Project configuration cannot use symbolic links or special files.",
        { path: item },
      )
  }
}

const unsafeConfigPathSegments = new Set([
  "__proto__",
  "constructor",
  "prototype",
])

function configurationValue(value: unknown): TomlValue {
  if (typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (Array.isArray(value)) return value.map(configurationValue)
  if (
    typeof value === "object" &&
    value !== null &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  ) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => {
        if (unsafeConfigPathSegments.has(key))
          throw new ConfigurationError(
            "Configuration value contains an invalid key.",
          )
        return [key, configurationValue(entry)]
      }),
    )
  }
  throw new ConfigurationError(
    "Configuration values must be TOML-compatible JSON values; null is not supported.",
  )
}

export async function withConfigWriteLock<T>(
  configPath: string,
  write: () => Promise<T>,
): Promise<T> {
  await mkdir(dirname(configPath), { recursive: true })
  const lock = await open(`${configPath}.yakitori.lock`, "a+", 0o600)
  try {
    await flockPromise(lock.fd, "ex")
    try {
      return await write()
    } finally {
      await flockPromise(lock.fd, "un")
    }
  } finally {
    await lock.close()
  }
}

function flockPromise(
  fileDescriptor: number,
  operation: "ex" | "un",
): Promise<void> {
  return new Promise((resolvePromise, rejectPromise) => {
    flock(fileDescriptor, operation, (error) => {
      if (error === null) resolvePromise()
      else rejectPromise(error)
    })
  })
}

async function writeAtomically(
  path: string,
  content: string,
  expectedVersion: string,
  check?: () => Promise<void>,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, content, {
      encoding: "utf8",
      mode: 0o600,
      flag: "wx",
    })
    await check?.()
    // The lock serializes Yakitori writers. Recheck after staging to detect
    // external edits through this point; an editor ignoring the lock can still
    // race the final read/rename pair.
    const current = await readFile(path, "utf8").catch((error) => {
      if (isMissingFile(error)) return ""
      throw error
    })
    if (fingerprint(current) !== expectedVersion)
      throw new ConfigVersionConflictError()
    await rename(temporary, path)
  } catch (error) {
    try {
      await unlink(temporary)
    } catch (cleanupError) {
      if (!isMissingFile(cleanupError)) {
        throw new AggregateError(
          [error, cleanupError],
          "Config write and temporary-file cleanup both failed.",
          { cause: error },
        )
      }
    }
    throw error
  }
}

type ConfigDocument = Readonly<{
  content: string
  value: TomlTable
  version: string
}>

async function readConfigDocument(
  configPath: string,
): Promise<ConfigDocument | undefined> {
  let content: string
  try {
    content = await readFile(configPath, "utf8")
  } catch (error) {
    if (isMissingFile(error)) return undefined
    throw error
  }

  return parseConfigDocument(configPath, content)
}

function parseConfigDocument(path: string, content: string): ConfigDocument {
  try {
    return {
      content,
      value: parse(content, { integersAsBigInt: "asNeeded" }),
      version: fingerprint(content),
    }
  } catch (cause) {
    if (!(cause instanceof TomlError)) throw cause
    // TomlError.message includes a source code excerpt. Configuration files may
    // contain credentials, so only return the parser summary and source range.
    const detail = cause.message
      .split(/\r?\n/, 1)[0]
      ?.replace(/^Invalid TOML document:\s*/, "")
    throw new ConfigurationError(
      detail === undefined || detail.length === 0
        ? "Invalid TOML document."
        : `TOML parse error at line ${String(cause.line)}, column ${String(cause.column)}: ${detail}`,
      {
        code: "syntax",
        path,
        range: {
          start: { line: cause.line, column: cause.column },
          end: { line: cause.line, column: cause.column },
        },
        cause,
      },
    )
  }
}

type LoadedConfigLayer = Readonly<{
  source: ConfigLayerSource
  path: string
  content: string
  value: TomlTable
  version: string
  disabledReason?: string
}>

async function readConfigurationSnapshot(
  configPath: string,
  input: ConfigReadInput & Readonly<{ workspaceRoot?: string }>,
  candidate?: ConfigDocument,
  projectCandidate?: ConfigDocument & { path: string },
): Promise<ConfigurationSnapshot> {
  const user = candidate ?? (await readConfigDocument(configPath))
  const layers: LoadedConfigLayer[] = [
    {
      source: "user",
      path: configPath,
      content: user?.content ?? "",
      value: user?.value ?? {},
      version: user?.version ?? fingerprint(""),
    },
  ]
  const trust = await projectTrustPaths(user?.value ?? {})

  if (input.cwd !== undefined) {
    const workspaceRoot = await realpath(input.workspaceRoot ?? input.cwd)
    const cwd = await realpath(input.cwd)
    requireInside(workspaceRoot, cwd, "Configuration cwd")
    for (const directory of directoriesFromRoot(workspaceRoot, cwd)) {
      const projectPath = join(directory, ".yakitori", "config.toml")
      const layer = await readProjectLayer(
        projectPath,
        trust,
        projectCandidate?.path === projectPath
          ? projectCandidate.content
          : undefined,
        input.includeMcp === true && directory === workspaceRoot,
      )
      if (layer !== undefined) layers.push(layer)
    }
  }

  const origins: Record<string, ConfigOrigin> = {}
  let effective: TomlTable = {}
  for (const layer of layers) {
    if (layer.disabledReason !== undefined) continue
    effective = mergeTables(effective, layer.value)
    recordOrigins(layer.value, "", layer, origins)
  }
  const instructionOrigin = origins.model_instructions_file
  let configuration: UserConfiguration
  try {
    configuration = await configurationFromConfig(
      effective,
      instructionOrigin === undefined
        ? dirname(configPath)
        : dirname(instructionOrigin.path),
      {
        paths: dirname(origins["skills.paths"]?.path ?? configPath),
        config: dirname(origins["skills.config"]?.path ?? configPath),
      },
      hooksFromLayers(layers),
    )
  } catch (error) {
    if (!(error instanceof ConfigurationError) || error.path !== undefined) {
      throw error
    }
    throw locateConfigurationError(error, layers, origins)
  }
  return {
    configuration,
    effective: jsonSafeTomlTable(effective),
    origins,
    layers: layers.map(({ source, path, version, disabledReason, value }) => ({
      source,
      path,
      version,
      ...(input.includeMcp
        ? {
            mcpServers: isTomlTable(value.mcp_servers)
              ? (value.mcp_servers as Record<string, McpSettingsEntry>)
              : {},
          }
        : {}),
      ...(disabledReason === undefined ? {} : { disabledReason }),
    })),
  }
}

async function readProjectLayer(
  path: string,
  projectTrust: ReadonlyMap<string, ProjectTrustLevel>,
  candidate?: string,
  includeMissing = false,
): Promise<LoadedConfigLayer | undefined> {
  let content: string
  try {
    content = candidate ?? (await readFile(path, "utf8"))
  } catch (error) {
    if (!isMissingFile(error)) throw error
    if (!includeMissing) return undefined
    content = ""
  }
  const projectDirectory = dirname(dirname(path))
  const trustLevel = projectTrustLevel(projectDirectory, projectTrust)
  if (trustLevel !== "trusted") {
    return {
      source: "project",
      path,
      content,
      value: {},
      version: fingerprint(content),
      disabledReason:
        trustLevel === "untrusted"
          ? "project is explicitly untrusted"
          : "project is not trusted",
    }
  }
  const { value } = parseConfigDocument(path, content)
  if (value.engines !== undefined)
    throw new ConfigurationError(
      "Engines must be configured in the user configuration.",
      { path, keyPath: "engines" },
    )
  if (value.plugins !== undefined)
    throw new ConfigurationError(
      "Plugins must be configured in the user configuration.",
      { path, keyPath: "plugins" },
    )
  if (value.preferences !== undefined)
    throw new ConfigurationError(
      "Preferences must be configured in the user configuration.",
      { path, keyPath: "preferences" },
    )
  if (value.memory !== undefined)
    throw new ConfigurationError(
      "Memory must be configured in the user configuration.",
      { path, keyPath: "memory" },
    )
  if (isTomlTable(value.hooks) && value.hooks.state !== undefined)
    throw new ConfigurationError(
      "Hook state must be configured in the user configuration.",
      { path, keyPath: "hooks.state" },
    )
  return {
    source: "project",
    path,
    content,
    value,
    version: fingerprint(content),
  }
}

type ProjectTrustLevel = "trusted" | "untrusted"

async function projectTrustPaths(
  value: TomlTable,
): Promise<ReadonlyMap<string, ProjectTrustLevel>> {
  const projects = value.projects
  if (!isTomlTable(projects)) return new Map()
  return new Map(
    await Promise.all(
      Object.entries(projects).flatMap(([path, entry]) =>
        isTomlTable(entry) &&
        (entry.trust_level === "trusted" || entry.trust_level === "untrusted")
          ? [normalizeProjectTrustPath(path, entry.trust_level)]
          : [],
      ),
    ),
  )
}

async function normalizeProjectTrustPath(
  path: string,
  trustLevel: ProjectTrustLevel,
): Promise<readonly [string, ProjectTrustLevel]> {
  if (!isAbsolute(path)) {
    throw new ConfigurationError(`Project trust path must be absolute: ${path}`)
  }
  const normalized = await realpath(path).catch((error) => {
    if (isMissingFile(error)) return resolve(path)
    throw error
  })
  return [normalized, trustLevel]
}

function projectTrustLevel(
  projectDirectory: string,
  projectTrust: ReadonlyMap<string, ProjectTrustLevel>,
): ProjectTrustLevel | undefined {
  let match: { path: string; level: ProjectTrustLevel } | undefined
  for (const [candidate, level] of projectTrust) {
    if (
      (projectDirectory === candidate ||
        projectDirectory.startsWith(`${candidate}${sep}`)) &&
      (match === undefined || candidate.length > match.path.length)
    ) {
      match = { path: candidate, level }
    }
  }
  return match?.level
}

function directoriesFromRoot(root: string, cwd: string): readonly string[] {
  const directories = [cwd]
  let current = cwd
  while (current !== root) {
    current = dirname(current)
    directories.push(current)
  }
  return directories.reverse()
}

function requireInside(root: string, path: string, label: string): void {
  const child = relative(root, path)
  if (child === "" || (!child.startsWith(`..${sep}`) && child !== "..")) return
  throw new ConfigurationError(`${label} is outside the workspace: ${path}`)
}

function mergeTables(base: TomlTable, overlay: TomlTable): TomlTable {
  const merged: TomlTable = { ...base }
  for (const [key, value] of Object.entries(overlay)) {
    const previous = merged[key]
    merged[key] =
      isTomlTable(previous) && isTomlTable(value)
        ? mergeTables(previous, value)
        : structuredClone(value)
  }
  return merged
}

function recordOrigins(
  value: TomlTable,
  prefix: string,
  layer: LoadedConfigLayer,
  origins: Record<string, ConfigOrigin>,
): void {
  for (const [key, entry] of Object.entries(value)) {
    const path = prefix === "" ? key : `${prefix}.${key}`
    if (isTomlTable(entry)) {
      recordOrigins(entry, path, layer, origins)
      continue
    }
    origins[path] = {
      source: layer.source,
      path: layer.path,
      version: layer.version,
    }
  }
}

function jsonSafeTomlTable(value: TomlTable): TomlTableWithoutBigInt {
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      jsonSafeTomlValue(entry),
    ]),
  )
}

function jsonSafeTomlValue(value: TomlValue): TomlValueWithoutBigInt {
  if (typeof value === "bigint") return value.toString(10)
  if (Array.isArray(value)) return value.map(jsonSafeTomlValue)
  if (value instanceof Date) return value
  if (isTomlTable(value)) return jsonSafeTomlTable(value)
  return value
}

function fingerprint(content: string): string {
  return createHash("sha256").update(content).digest("hex")
}

async function configurationFromConfig(
  value: TomlTable,
  baseDirectory: string,
  skillDirectories = { paths: baseDirectory, config: baseDirectory },
  layeredHooks?: HookConfiguration,
): Promise<UserConfiguration> {
  const agents = agentsFromConfig(value.agents)
  const memory = memoryFromConfig(value.memory)
  const plugins = pluginsFromConfig(value.plugins)
  const preferences = preferencesFromConfig(value.preferences)
  const engines = enginesFromConfig(value.engines)
  const threadDefaults = threadDefaultsFromConfig(value.thread_defaults)
  const usage = usageFromConfig(value.usage)
  const preference = preferenceFromConfig(value)
  const baseInstructions = await baseInstructionsFromConfig(
    value,
    baseDirectory,
  )
  const shellEnvironmentPolicy = shellEnvironmentPolicyFromConfig(value)
  const rolloutBudget = rolloutBudgetFromConfig(value)
  const mcpServers = mcpServersFromConfig(value)
  const modelProviders = providersFromConfig(value.model_providers)
  const hooks = layeredHooks ?? hooksFromConfig(value)
  const instructionConfiguration = instructionsFromConfig(
    value,
    skillDirectories,
  )
  const modelContextWindowTokens = value.model_context_window
  if (
    modelContextWindowTokens !== undefined &&
    (typeof modelContextWindowTokens !== "number" ||
      !Number.isSafeInteger(modelContextWindowTokens) ||
      modelContextWindowTokens <= 0)
  ) {
    throw new ConfigurationError(
      "model_context_window must be a positive integer.",
    )
  }
  const modelAutoCompactTokenLimit = value.model_auto_compact_token_limit
  if (
    modelAutoCompactTokenLimit !== undefined &&
    (typeof modelAutoCompactTokenLimit !== "number" ||
      !Number.isSafeInteger(modelAutoCompactTokenLimit) ||
      modelAutoCompactTokenLimit <= 0)
  ) {
    throw new ConfigurationError(
      "model_auto_compact_token_limit must be a positive integer.",
    )
  }
  const modelAutoCompactTokenLimitScope =
    value.model_auto_compact_token_limit_scope
  const modelTransport = modelTransportFromConfig(value.model_transport)
  if (
    modelAutoCompactTokenLimitScope !== undefined &&
    modelAutoCompactTokenLimitScope !== "total" &&
    modelAutoCompactTokenLimitScope !== "body_after_prefix"
  ) {
    throw new ConfigurationError(
      'model_auto_compact_token_limit_scope must be "total" or "body_after_prefix".',
    )
  }
  return {
    ...instructionConfiguration,
    ...(preferences === undefined ? {} : { preferences }),
    ...(memory === undefined ? {} : { memory }),
    ...(usage === undefined ? {} : { usage }),
    ...(engines === undefined ? {} : { engines }),
    ...(threadDefaults === undefined ? {} : { threadDefaults }),
    ...(agents === undefined ? {} : { agents }),
    ...(plugins === undefined ? {} : { plugins }),
    ...(value.models === undefined
      ? {}
      : { models: modelSettingsFromConfig(value.models) }),
    ...(Object.keys(modelProviders).length === 0 ? {} : { modelProviders }),
    ...(preference === undefined ? {} : { preference }),
    ...(rolloutBudget === undefined ? {} : { rolloutBudget }),
    ...(baseInstructions === undefined ? {} : { baseInstructions }),
    ...(modelContextWindowTokens === undefined
      ? {}
      : { modelContextWindowTokens }),
    ...(modelAutoCompactTokenLimit === undefined
      ? {}
      : { modelAutoCompactTokenLimit }),
    ...(modelAutoCompactTokenLimitScope === undefined
      ? {}
      : { modelAutoCompactTokenLimitScope }),
    ...(modelTransport === undefined ? {} : { modelTransport }),
    ...(shellEnvironmentPolicy === undefined ? {} : { shellEnvironmentPolicy }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
    ...(hooks === undefined ? {} : { hooks }),
  }
}

function preferencesFromConfig(
  value: TomlValue | undefined,
): Preferences | undefined {
  if (value === undefined) return undefined
  if (!isTomlTable(value)) {
    throw new ConfigurationError("preferences must be a table.", {
      keyPath: "preferences",
    })
  }
  const defaults = preferencesToToml(defaultPreferences)
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(defaults, key)) {
      throw new ConfigurationError(`Unknown preferences field: ${key}.`, {
        keyPath: `preferences.${key}`,
      })
    }
    if (
      typeof defaults[key as keyof typeof defaults] === "boolean" &&
      typeof value[key] !== "boolean"
    )
      throw new ConfigurationError(`preferences.${key} must be a boolean.`, {
        keyPath: `preferences.${key}`,
      })
  }
  if (value.language !== undefined && !isPreferenceLanguage(value.language)) {
    throw new ConfigurationError(
      'preferences.language must be "system", "en", or "zh-CN".',
      { keyPath: "preferences.language" },
    )
  }
  if (
    value.dictation_language !== undefined &&
    !isDictationLocale(value.dictation_language)
  ) {
    throw new ConfigurationError(
      'preferences.dictation_language must be "system", "zh-CN", or "en-US".',
      { keyPath: "preferences.dictation_language" },
    )
  }
  if (
    value.dictation_backend !== undefined &&
    !isDictationBackend(value.dictation_backend)
  ) {
    throw new ConfigurationError(
      'preferences.dictation_backend must be "apple", "local", "provider", or "custom".',
      { keyPath: "preferences.dictation_backend" },
    )
  }
  for (const field of [
    "dictation_local_model",
    "dictation_provider_target",
    "dictation_custom_endpoint",
    "dictation_custom_model",
    "dictation_cleanup_model",
    "dictation_dictionary",
  ] as const) {
    if (value[field] !== undefined && typeof value[field] !== "string") {
      throw new ConfigurationError(`preferences.${field} must be a string.`, {
        keyPath: `preferences.${field}`,
      })
    }
  }
  if (value.appearance !== undefined && !isAppearance(value.appearance)) {
    throw new ConfigurationError(
      'preferences.appearance must be "light", "dark", or "system".',
      { keyPath: "preferences.appearance" },
    )
  }
  if (
    value.send_shortcut !== undefined &&
    !isSendShortcut(value.send_shortcut)
  ) {
    throw new ConfigurationError(
      'preferences.send_shortcut must be "enter" or "mod-enter".',
      { keyPath: "preferences.send_shortcut" },
    )
  }
  if (
    value.notification_mode !== undefined &&
    !isNotificationMode(value.notification_mode)
  ) {
    throw new ConfigurationError(
      'preferences.notification_mode must be "off", "unfocused", or "always".',
      { keyPath: "preferences.notification_mode" },
    )
  }
  if (
    value.confirm_quit !== undefined &&
    !isQuitConfirmation(value.confirm_quit)
  ) {
    throw new ConfigurationError(
      'preferences.confirm_quit must be "active", "always", or "never".',
      { keyPath: "preferences.confirm_quit" },
    )
  }
  if (
    value.quit_shortcut !== undefined &&
    !isQuitShortcut(value.quit_shortcut)
  ) {
    throw new ConfigurationError(
      'preferences.quit_shortcut must be "single", "hold", or "double".',
      { keyPath: "preferences.quit_shortcut" },
    )
  }
  if (
    value.computer_picture_size !== undefined &&
    !isComputerPictureSize(value.computer_picture_size)
  ) {
    throw new ConfigurationError(
      'preferences.computer_picture_size must be "small" or "large".',
      { keyPath: "preferences.computer_picture_size" },
    )
  }
  return normalizePreferences(value)
}

function threadDefaultsFromConfig(
  value: TomlValue | undefined,
): ThreadDefaultsConfiguration | undefined {
  if (value === undefined) return undefined
  if (!isTomlTable(value)) {
    throw new ConfigurationError("thread_defaults must be a table.", {
      keyPath: "thread_defaults",
    })
  }
  const reserved = new Set(["constructor", "prototype", "__proto__"])
  const result: Record<
    string,
    Readonly<Record<string, ThreadModelDefaults>>
  > = {}
  for (const [engineId, rawModels] of Object.entries(value)) {
    const enginePath = `thread_defaults.${engineId}`
    if (!engineId.trim() || reserved.has(engineId)) {
      throw new ConfigurationError(
        `Invalid thread_defaults engine id: ${engineId}.`,
        { keyPath: enginePath },
      )
    }
    if (!isTomlTable(rawModels)) {
      throw new ConfigurationError(`${enginePath} must be a table.`, {
        keyPath: enginePath,
      })
    }
    const models: Record<string, ThreadModelDefaults> = {}
    for (const [modelId, rawEntry] of Object.entries(rawModels)) {
      const modelPath = `${enginePath}.${modelId}`
      if (!modelId.trim() || reserved.has(modelId)) {
        throw new ConfigurationError(
          `Invalid thread_defaults model id: ${modelId}.`,
          { keyPath: modelPath },
        )
      }
      if (!isTomlTable(rawEntry)) {
        throw new ConfigurationError(`${modelPath} must be a table.`, {
          keyPath: modelPath,
        })
      }
      for (const key of Object.keys(rawEntry)) {
        if (key !== "reasoning_effort") {
          throw new ConfigurationError(
            `Unknown thread_defaults field: ${key}.`,
            { code: "unknown_field", keyPath: `${modelPath}.${key}` },
          )
        }
      }
      const effort = rawEntry.reasoning_effort
      if (
        effort !== undefined &&
        (typeof effort !== "string" || effort.trim() === "")
      ) {
        throw new ConfigurationError(
          `${modelPath}.reasoning_effort must be a non-empty string.`,
          { keyPath: `${modelPath}.reasoning_effort` },
        )
      }
      models[modelId] = {
        ...(effort === undefined ? {} : { reasoningEffort: effort }),
      }
    }
    result[engineId] = models
  }
  return result
}

function usageFromConfig(
  value: TomlValue | undefined,
): UserConfiguration["usage"] {
  if (value === undefined) return undefined
  if (
    !isTomlTable(value) ||
    Object.keys(value).some((key) => key !== "disabled_sources")
  )
    throw new ConfigurationError("usage accepts only disabled_sources.", {
      keyPath: "usage",
    })
  const disabled = value.disabled_sources
  if (disabled === undefined) return {}
  if (!Array.isArray(disabled) || !disabled.every(isUsageSourceId))
    throw new ConfigurationError(
      "usage.disabled_sources must be a list of usage source IDs.",
      { keyPath: "usage.disabled_sources" },
    )
  return { disabledSources: [...new Set(disabled)] }
}

function pluginsFromConfig(
  value: TomlValue | undefined,
): UserConfiguration["plugins"] {
  if (value === undefined) return undefined
  if (
    !isTomlTable(value) ||
    Object.keys(value).some((key) => key !== "x_search" && key !== "web_search")
  )
    throw new ConfigurationError(
      "plugins accepts only web_search and x_search.",
      {
        keyPath: "plugins",
      },
    )
  const plugins =
    value.web_search === undefined
      ? {}
      : { webSearch: webSearchFromConfig(value.web_search) }
  const search = value.x_search
  if (search === undefined) return plugins
  if (!isTomlTable(search))
    throw new ConfigurationError("plugins.x_search must be a table.", {
      keyPath: "plugins.x_search",
    })
  for (const key of Object.keys(search)) {
    if (!["enabled", "account_id", "model"].includes(key))
      throw new ConfigurationError(`Unknown plugins.x_search field: ${key}.`, {
        code: "unknown_field",
        keyPath: `plugins.x_search.${key}`,
      })
  }
  const { enabled = false, account_id, model } = search
  if (typeof enabled !== "boolean")
    throw new ConfigurationError(
      "plugins.x_search.enabled must be a boolean.",
      {
        keyPath: "plugins.x_search.enabled",
      },
    )
  if (enabled && account_id === undefined)
    throw new ConfigurationError("X search requires a Grok account.", {
      keyPath: "plugins.x_search.account_id",
    })
  if (
    model !== undefined &&
    (typeof model !== "string" || !xSearchModels.some((id) => id === model))
  )
    throw new ConfigurationError(
      `plugins.x_search.model must be one of ${xSearchModels.join(", ")}.`,
      { keyPath: "plugins.x_search.model" },
    )
  return {
    ...plugins,
    xSearch: {
      enabled,
      ...(account_id === undefined
        ? {}
        : { accountId: requireProviderId(account_id) }),
      ...(model === undefined ? {} : { model }),
    },
  }
}

function webSearchFromConfig(value: TomlValue): WebSearchConfiguration {
  if (
    !isTomlTable(value) ||
    Object.keys(value).some(
      (key) => key !== "providers" && key !== "use_environment_keys",
    )
  )
    throw new ConfigurationError(
      "plugins.web_search accepts only providers and use_environment_keys.",
      { keyPath: "plugins.web_search" },
    )
  const { providers, use_environment_keys = false } = value
  if (
    !Array.isArray(providers) ||
    providers.length === 0 ||
    !providers.every((id): id is WebSearchProviderId =>
      webSearchProviders.some((provider) => provider === id),
    ) ||
    new Set(providers).size !== providers.length
  )
    throw new ConfigurationError(
      `Select one or more distinct providers from ${webSearchProviders.join(", ")}.`,
      { keyPath: "plugins.web_search.providers" },
    )
  if (typeof use_environment_keys !== "boolean")
    throw new ConfigurationError(
      "plugins.web_search.use_environment_keys must be a boolean.",
      { keyPath: "plugins.web_search.use_environment_keys" },
    )
  return { providers, useEnvironmentKeys: use_environment_keys }
}

function agentsFromConfig(
  value: TomlValue | undefined,
): AgentConfiguration | undefined {
  if (value === undefined) return undefined
  if (!isTomlTable(value)) {
    throw new ConfigurationError("agents must be a table.", {
      keyPath: "agents",
    })
  }
  for (const key of Object.keys(value)) {
    if (key !== "expose_model_overrides") {
      throw new ConfigurationError(`Unknown agents field: ${key}.`, {
        code: "unknown_field",
        keyPath: `agents.${key}`,
      })
    }
  }
  const exposeModelOverrides = value.expose_model_overrides
  if (
    exposeModelOverrides !== undefined &&
    typeof exposeModelOverrides !== "boolean"
  ) {
    throw new ConfigurationError(
      "agents.expose_model_overrides must be a boolean.",
      {
        keyPath: "agents.expose_model_overrides",
      },
    )
  }
  return exposeModelOverrides === undefined ? {} : { exposeModelOverrides }
}

function memoryFromConfig(
  value: TomlValue | undefined,
): MemoryConfiguration | undefined {
  if (value === undefined) return undefined
  if (!isTomlTable(value)) {
    throw new ConfigurationError("memory must be a table.", {
      keyPath: "memory",
    })
  }
  for (const key of Object.keys(value)) {
    if (key !== "enabled") {
      throw new ConfigurationError(`Unknown memory field: ${key}.`, {
        code: "unknown_field",
        keyPath: `memory.${key}`,
      })
    }
  }
  const enabled = value.enabled
  if (enabled !== undefined && typeof enabled !== "boolean") {
    throw new ConfigurationError("memory.enabled must be a boolean.", {
      keyPath: "memory.enabled",
    })
  }
  return enabled === undefined ? {} : { enabled }
}

function modelTransportFromConfig(
  value: TomlValue | undefined,
): ModelTransportPolicy | undefined {
  if (value === undefined) return undefined
  if (!isTomlTable(value)) {
    throw new ConfigurationError("model_transport must be a table.", {
      keyPath: "model_transport",
    })
  }
  const defaults = modelRequestPolicyFromTable(value, "model_transport", [
    "providers",
  ])
  const configuredProviders = value.providers
  if (configuredProviders === undefined) return defaults
  if (!isTomlTable(configuredProviders)) {
    throw new ConfigurationError("model_transport.providers must be a table.", {
      keyPath: "model_transport.providers",
    })
  }
  const providers = Object.fromEntries(
    Object.entries(configuredProviders).map(([provider, configured]) => {
      if (provider.trim().length === 0 || !isTomlTable(configured)) {
        throw new ConfigurationError(
          `model_transport.providers.${provider} must be a table.`,
          { keyPath: `model_transport.providers.${provider}` },
        )
      }
      return [
        provider,
        modelRequestPolicyFromTable(
          configured,
          `model_transport.providers.${provider}`,
        ),
      ]
    }),
  )
  return { ...defaults, providers }
}

function modelRequestPolicyFromTable(
  value: TomlTable,
  keyPath: string,
  additionalFields: readonly string[] = [],
): ModelRequestPolicy {
  const fields = {
    max_attempts: "maxAttempts",
    rate_limit_max_attempts: "rateLimitMaxAttempts",
    stream_idle_timeout_ms: "streamIdleTimeoutMs",
  } as const
  for (const key of Object.keys(value)) {
    if (!Object.hasOwn(fields, key) && !additionalFields.includes(key)) {
      throw new ConfigurationError(`Unknown ${keyPath} field: ${key}.`, {
        code: "unknown_field",
        keyPath: `${keyPath}.${key}`,
      })
    }
  }
  const result: Record<string, number> = {}
  for (const [configName, propertyName] of Object.entries(fields)) {
    const configured = value[configName]
    if (configured === undefined) continue
    if (
      typeof configured !== "number" ||
      !Number.isSafeInteger(configured) ||
      configured <= 0 ||
      (configName === "stream_idle_timeout_ms" &&
        configured > MAX_TIMER_DELAY_MS)
    ) {
      throw new ConfigurationError(
        configName === "stream_idle_timeout_ms"
          ? `${keyPath}.${configName} must be an integer between 1 and ${String(MAX_TIMER_DELAY_MS)} milliseconds.`
          : `${keyPath}.${configName} must be a positive integer.`,
        { keyPath: `${keyPath}.${configName}` },
      )
    }
    result[propertyName] = configured
  }
  return result
}

function locateConfigurationError(
  error: ConfigurationError,
  layers: readonly LoadedConfigLayer[],
  origins: Readonly<Record<string, ConfigOrigin>>,
): ConfigurationError {
  const keyPath = error.keyPath ?? inferConfigurationKey(error.message, origins)
  const origin = keyPath === undefined ? undefined : origins[keyPath]
  const located =
    keyPath === undefined
      ? undefined
      : [...layers]
          .reverse()
          .filter((candidate) => candidate.disabledReason === undefined)
          .map((candidate) => ({
            layer: candidate,
            range: findConfigKeyRange(candidate.content, keyPath),
          }))
          .find((candidate) => candidate.range !== undefined)
  const layer =
    located?.layer ??
    layers.find((candidate) => candidate.path === origin?.path) ??
    [...layers]
      .reverse()
      .find((candidate) => candidate.disabledReason === undefined)
  if (layer === undefined) return error
  const range = located?.range
  return new ConfigurationError(error.message, {
    code: error.code,
    path: layer.path,
    ...(range === undefined ? {} : { range }),
    ...(keyPath === undefined ? {} : { keyPath }),
    cause: error.cause ?? error,
  })
}

function inferConfigurationKey(
  message: string,
  origins: Readonly<Record<string, ConfigOrigin>>,
): string | undefined {
  const originKey = Object.keys(origins)
    .sort((left, right) => right.length - left.length)
    .find(
      (key) =>
        message.startsWith(key) ||
        message.startsWith(`${key.split(".").at(-1) ?? key} `),
    )
  if (originKey !== undefined) return originKey
  return /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/.exec(message)?.[0]
}

function findConfigKeyRange(
  content: string,
  keyPath: string,
): import("./config-errors.ts").ConfigTextRange | undefined {
  const expected = keyPath.split(".")
  const lines = content.split(/\r?\n/)
  let tablePath: readonly string[] = []
  let enclosingTable: import("./config-errors.ts").ConfigTextRange | undefined
  let enclosingDepth = 0
  for (const [index, line] of lines.entries()) {
    const table = /^\s*\[(?!\[)(.+)\]\s*(?:#.*)?$/.exec(line)
    const arrayTable = /^\s*\[\[(.+)\]\]\s*(?:#.*)?$/.exec(line)
    const tableKey = parseTomlDottedKey(table?.[1] ?? arrayTable?.[1])
    if (tableKey !== undefined) {
      tablePath = tableKey
      if (samePath(tablePath, expected)) {
        const raw = table?.[1] ?? arrayTable?.[1]
        if (raw === undefined) continue
        const column = line.indexOf(raw) + 1
        return {
          start: { line: index + 1, column },
          end: { line: index + 1, column: column + raw.length },
        }
      }
      if (
        tablePath.length > enclosingDepth &&
        tablePath.every((segment, pathIndex) => segment === expected[pathIndex])
      ) {
        const raw = table?.[1] ?? arrayTable?.[1]
        if (raw !== undefined) {
          const column = line.indexOf(raw) + 1
          enclosingTable = {
            start: { line: index + 1, column },
            end: { line: index + 1, column: column + raw.length },
          }
          enclosingDepth = tablePath.length
        }
      }
      continue
    }

    const assignment =
      /^(\s*)((?:"(?:\\.|[^"])*"|'[^']*'|[A-Za-z0-9_-]+)(?:\s*\.\s*(?:"(?:\\.|[^"])*"|'[^']*'|[A-Za-z0-9_-]+))*)\s*=/.exec(
        line,
      )
    const raw = assignment?.[2]
    const assignmentPath = parseTomlDottedKey(raw)
    if (
      raw === undefined ||
      assignmentPath === undefined ||
      !samePath([...tablePath, ...assignmentPath], expected)
    ) {
      continue
    }
    const column = (assignment?.[1]?.length ?? 0) + 1
    return {
      start: { line: index + 1, column },
      end: { line: index + 1, column: column + raw.length },
    }
  }
  return enclosingTable
}

function parseTomlDottedKey(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined
  const segments: string[] = []
  let index = 0
  while (index < raw.length) {
    while (/\s/.test(raw[index] ?? "")) index += 1
    const quote = raw[index]
    if (quote === '"' || quote === "'") {
      index += 1
      let value = ""
      for (;;) {
        const character = raw[index]
        if (character === undefined) return undefined
        if (character === quote) {
          index += 1
          break
        }
        if (quote === '"' && character === "\\") {
          const escaped = raw[index + 1]
          if (escaped === undefined) return undefined
          value += escaped
          index += 2
          continue
        }
        value += character
        index += 1
      }
      segments.push(value)
    } else {
      const match = /^[A-Za-z0-9_-]+/.exec(raw.slice(index))
      if (match === null) return undefined
      segments.push(match[0])
      index += match[0].length
    }
    while (/\s/.test(raw[index] ?? "")) index += 1
    if (index === raw.length) return segments
    if (raw[index] !== ".") return undefined
    index += 1
  }
  return segments.length === 0 ? undefined : segments
}

function samePath(left: readonly string[], right: readonly string[]): boolean {
  return (
    left.length === right.length &&
    left.every((segment, index) => segment === right[index])
  )
}

function instructionsFromConfig(
  value: TomlTable,
  directories: Readonly<{ paths: string; config: string }>,
): Readonly<{
  skills?: SkillConfiguration
  projectRootMarkers?: readonly string[]
  projectInstructionFilenames?: readonly string[]
}> {
  const readStringList = (
    value: unknown,
    field: string,
  ): string[] | undefined => {
    if (value === undefined) return undefined
    if (!Array.isArray(value)) {
      throw new ConfigurationError(
        `${field} must be an array of nonempty strings.`,
      )
    }
    return value.map((item) => {
      if (typeof item !== "string" || item.trim() === "") {
        throw new ConfigurationError(
          `${field} must be an array of nonempty strings.`,
        )
      }
      return item
    })
  }
  const result: {
    skills?: SkillConfiguration
    projectRootMarkers?: string[]
    projectInstructionFilenames?: string[]
  } = {}
  const markers = readStringList(
    value.project_root_markers,
    "project_root_markers",
  )
  const filenames = readStringList(
    value.project_doc_fallback_filenames,
    "project_doc_fallback_filenames",
  )
  for (const name of [...(markers ?? []), ...(filenames ?? [])]) {
    if (name === "." || name === ".." || /[/\\]/.test(name)) {
      throw new ConfigurationError(
        "Instruction marker and fallback names must be single filenames.",
      )
    }
  }
  if (markers !== undefined) result.projectRootMarkers = markers
  if (filenames !== undefined) result.projectInstructionFilenames = filenames

  const configured = value.skills
  if (configured === undefined) return result
  if (!isTomlTable(configured))
    throw new ConfigurationError("skills must be a table.")
  const resolveSkillPath = (raw: string, baseDirectory: string) =>
    raw.startsWith("~/")
      ? resolve(homedir(), raw.slice(2))
      : resolve(baseDirectory, raw)
  const paths = readStringList(configured.paths, "skills.paths")?.map((raw) =>
    resolveSkillPath(raw, directories.paths),
  )
  const rules = configured.config
  if (rules !== undefined && !Array.isArray(rules)) {
    throw new ConfigurationError("skills.config must be an array of tables.")
  }
  const config = (rules ?? []).map((rule) => {
    if (!isTomlTable(rule) || typeof rule.enabled !== "boolean") {
      throw new ConfigurationError(
        "Each skills.config entry must be a table with a boolean enabled field.",
      )
    }
    if (rule.name !== undefined) {
      if (
        typeof rule.name !== "string" ||
        rule.name.trim() === "" ||
        rule.path !== undefined
      ) {
        throw new ConfigurationError(
          "A skills.config name selector requires a nonempty name and no path.",
        )
      }
      return { name: rule.name, enabled: rule.enabled }
    }
    if (typeof rule.path !== "string" || rule.path.trim() === "") {
      throw new ConfigurationError(
        "A skills.config path selector requires a nonempty path.",
      )
    }
    return {
      path: resolveSkillPath(rule.path, directories.config),
      enabled: rule.enabled,
    }
  })
  result.skills = paths === undefined ? { config } : { paths, config }
  return result
}

type RawHookGroup = TomlTable & { hooks: TomlTable[] }

function removeHookAndShiftState(
  path: string,
  groups: RawHookGroup[],
  states: TomlTable,
  previous: ExtensionHookSummary,
) {
  const { event, groupIndex, handlerIndex } = previous
  const group = groups[groupIndex]
  if (!group?.hooks[handlerIndex])
    throw new ConfigurationError("User hook entry no longer exists.")
  delete states[previous.key]
  group.hooks.splice(handlerIndex, 1)

  // Move left in order, including absent states. Matching by command would
  // conflate identical handlers with different approvals.
  const key = (index: number, slot: number) =>
    hookDeclarationKey(path, event, index, slot)
  const move = (from: string, to: string) => {
    const state = states[from]
    if (state === undefined) delete states[to]
    else states[to] = state
    delete states[from]
  }
  if (group.hooks.length) {
    for (let slot = handlerIndex; slot < group.hooks.length; slot++)
      move(key(groupIndex, slot + 1), key(groupIndex, slot))
  } else {
    groups.splice(groupIndex, 1)
    for (const [index, remaining] of groups.entries()) {
      if (index < groupIndex) continue
      for (const slot of remaining.hooks.keys())
        move(key(index + 1, slot), key(index, slot))
    }
  }
}

async function writeUserHook(
  path: string,
  { expectedVersion, previous, hook }: UserHookWrite,
): Promise<void> {
  const document = await readConfigDocument(path)
  if ((document?.version ?? fingerprint("")) !== expectedVersion)
    throw new ConfigVersionConflictError()

  // Validate before editing the raw tables so unknown fields and TOML types
  // survive. Runtime configuration omits disabled handlers and their indices.
  const value = document?.value ?? {}
  hooksFromConfig(value)
  hookStatesFromConfig(value)
  const hooks = (value.hooks ?? {}) as TomlTable
  const states = (hooks.state ?? {}) as TomlTable
  const groupsFor = (event: HookEvent) => (hooks[event] ?? []) as RawHookGroup[]
  let editedGroup: RawHookGroup | undefined
  let editedHandler: TomlTable = {}
  let editedState: TomlTable = {}

  if (previous) {
    const { event, groupIndex, handlerIndex } = previous
    const groups = groupsFor(event)
    const group = groups[groupIndex]
    const handler = group?.hooks[handlerIndex]
    if (
      previous.source !== "user" ||
      previous.key !== hookDeclarationKey(path, event, groupIndex, handlerIndex) ||
      !group ||
      !handler
    )
      throw new ConfigurationError("User hook entry no longer exists.")
    editedHandler = handler
    editedState = (states[previous.key] ?? {}) as TomlTable
    if (hook?.event === event && group.hooks.length === 1) {
      editedGroup = group
    } else {
      removeHookAndShiftState(path, groups, states, previous)
      if (!groups.length) delete hooks[event]
    }
  }

  if (hook) {
    const groups = groupsFor(hook.event)
    if (!editedGroup) {
      editedGroup = { hooks: [editedHandler] }
      groups.push(editedGroup)
      hooks[hook.event] = groups
    }
    if (hook.matcher === undefined) delete editedGroup.matcher
    else editedGroup.matcher = hook.matcher
    editedHandler.type = "command"
    editedHandler.command = hook.command
    if (hook.timeoutMs === undefined) delete editedHandler.timeout_ms
    else editedHandler.timeout_ms = hook.timeoutMs
    if (hook.async === undefined) delete editedHandler.async
    else editedHandler.async = hook.async
    delete editedHandler.trusted_hash
    const key = hookDeclarationKey(
      path,
      hook.event,
      groups.indexOf(editedGroup),
      0,
    )
    states[key] = {
      ...editedState,
      enabled: editedState.enabled ?? true,
      trusted_hash: hookHandlerHash({ type: "command", ...hook }),
    }
    hooks.state = states
  }
  const candidate = await updatedDocument(path, document, { ...value, hooks })
  await readConfigurationSnapshot(path, {}, candidate)
  await writeAtomically(path, candidate.content, expectedVersion)
}

type HookStateEntry = Readonly<{
  enabled?: boolean
  trustedHash?: string
}>

function hookStatesFromConfig(
  value: TomlTable,
): Readonly<Record<string, HookStateEntry>> {
  const configured = value.hooks
  if (configured === undefined) return {}
  if (!isTomlTable(configured)) {
    throw new ConfigurationError("hooks must be a table.")
  }
  const stateTable = configured.state
  if (stateTable === undefined) return {}
  if (!isTomlTable(stateTable)) {
    throw new ConfigurationError("hooks.state must be a table.", {
      keyPath: "hooks.state",
    })
  }
  const states: Record<string, HookStateEntry> = {}
  for (const [key, raw] of Object.entries(stateTable)) {
    if (!isTomlTable(raw)) {
      throw new ConfigurationError(`hooks.state.${key} must be a table.`, {
        keyPath: `hooks.state.${key}`,
      })
    }
    if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
      throw new ConfigurationError(
        `hooks.state.${key}.enabled must be a boolean.`,
        { keyPath: `hooks.state.${key}.enabled` },
      )
    }
    if (
      raw.trusted_hash !== undefined &&
      typeof raw.trusted_hash !== "string"
    ) {
      throw new ConfigurationError(
        `hooks.state.${key}.trusted_hash must be a string.`,
        { keyPath: `hooks.state.${key}.trusted_hash` },
      )
    }
    states[key] = {
      ...(raw.enabled === undefined ? {} : { enabled: raw.enabled }),
      ...(raw.trusted_hash === undefined
        ? {}
        : { trustedHash: raw.trusted_hash }),
    }
  }
  return states
}

function hooksFromLayers(
  layers: readonly LoadedConfigLayer[],
): HookConfiguration | undefined {
  const userLayer = layers.find((layer) => layer.source === "user")
  const userStates = userLayer ? hookStatesFromConfig(userLayer.value) : {}
  const accumulated: Partial<Record<HookEvent, HookMatcherGroup[]>> = {}
  let hasHooksTable = false
  for (const layer of layers) {
    if (layer.disabledReason !== undefined) continue
    let parsed: HookConfiguration | undefined
    try {
      parsed = hooksFromConfig(layer.value)
    } catch (error) {
      if (error instanceof ConfigurationError && error.path === undefined)
        throw new ConfigurationError(error.message, {
          path: layer.path,
          cause: error,
          ...(error.keyPath === undefined ? {} : { keyPath: error.keyPath }),
        })
      throw error
    }
    if (parsed === undefined) continue
    hasHooksTable = true
    for (const [eventName, groups] of Object.entries(parsed)) {
      const event = eventName as HookEvent
      if (!groups) continue
      let target = accumulated[event]
      if (!target) {
        target = []
        accumulated[event] = target
      }
      for (const [groupIndex, group] of groups.entries()) {
        const effectiveHooks: HookHandler[] = []
        for (const [handlerIndex, handler] of group.hooks.entries()) {
          const key = hookDeclarationKey(
            layer.path,
            event,
            groupIndex,
            handlerIndex,
          )
          const state = userStates[key]
          if (state?.enabled === false) continue
          // Project layers cannot self-attest trust via inline trusted_hash.
          const trustedHash =
            layer.source === "project"
              ? state?.trustedHash
              : (state?.trustedHash ?? handler.trustedHash)
          const { trustedHash: _inline, ...identity } = handler
          effectiveHooks.push({
            ...identity,
            ...(trustedHash === undefined ? {} : { trustedHash }),
          })
        }
        if (effectiveHooks.length > 0) {
          target.push({
            ...(group.matcher === undefined ? {} : { matcher: group.matcher }),
            hooks: effectiveHooks,
          })
        }
      }
    }
  }
  return hasHooksTable ? accumulated : undefined
}

async function inspectConfiguredHooks(
  configPath: string,
  input: ConfigReadInput & Readonly<{ workspaceRoot?: string }>,
): Promise<ExtensionHooksListResponse> {
  const user = await readConfigDocument(configPath)
  const userVersion = user?.version ?? fingerprint("")
  const userStates = user ? hookStatesFromConfig(user.value) : {}
  const trust = await projectTrustPaths(user?.value ?? {})
  const layers: {
    source: ConfigLayerSource
    path: string
    content: string
    value?: TomlTable
    projectUntrusted?: boolean
  }[] = [
    {
      source: "user",
      path: configPath,
      content: user?.content ?? "",
      value: user?.value ?? {},
    },
  ]
  if (input.cwd !== undefined) {
    const workspaceRoot = await realpath(input.workspaceRoot ?? input.cwd)
    const cwd = await realpath(input.cwd)
    requireInside(workspaceRoot, cwd, "Configuration cwd")
    for (const directory of directoriesFromRoot(workspaceRoot, cwd)) {
      const projectPath = join(directory, ".yakitori", "config.toml")
      let content: string
      try {
        content = await readFile(projectPath, "utf8")
      } catch (error) {
        if (isMissingFile(error)) continue
        throw error
      }
      const untrusted = projectTrustLevel(directory, trust) !== "trusted"
      layers.push({
        source: "project",
        path: projectPath,
        content,
        projectUntrusted: untrusted,
      })
    }
  }

  const hooks: ExtensionHookSummary[] = []
  const warnings: string[] = []
  for (const layer of layers) {
    let table: TomlTable | undefined = layer.value
    if (table === undefined) {
      if (layer.content.trim() === "") continue
      try {
        table = parseConfigDocument(layer.path, layer.content).value
      } catch (error) {
        warnings.push(
          `${layer.path}: ${error instanceof Error ? error.message : String(error)}`,
        )
        continue
      }
    }
    let parsed: HookConfiguration | undefined
    try {
      parsed = hooksFromConfig(table)
    } catch (error) {
      warnings.push(
        `${layer.path}: ${error instanceof Error ? error.message : String(error)}`,
      )
      continue
    }
    if (!parsed) continue
    for (const [eventName, groups] of Object.entries(parsed)) {
      const event = eventName as HookEvent
      if (!groups) continue
      for (const [groupIndex, group] of groups.entries()) {
        for (const [handlerIndex, handler] of group.hooks.entries()) {
          const { trustedHash: inlineTrust, ...identity } = handler
          const currentHash = hookHandlerHash(identity)
          const key = hookDeclarationKey(
            layer.path,
            event,
            groupIndex,
            handlerIndex,
          )
          const state = userStates[key]
          const recordedTrust =
            layer.source === "project"
              ? state?.trustedHash
              : (state?.trustedHash ?? inlineTrust)
          const trustStatus: HookTrustStatus =
            recordedTrust === undefined
              ? "untrusted"
              : recordedTrust === currentHash
                ? "trusted"
                : "modified"
          hooks.push({
            key,
            event,
            ...(group.matcher === undefined ? {} : { matcher: group.matcher }),
            command: handler.command,
            timeoutMs: handler.timeoutMs ?? 10_000,
            async: handler.async ?? false,
            source: layer.source,
            sourcePath: layer.path,
            groupIndex,
            handlerIndex,
            enabled: state?.enabled ?? true,
            currentHash,
            trustStatus,
            ...(layer.projectUntrusted ? { projectUntrusted: true } : {}),
          })
        }
      }
    }
  }
  return {
    hooks,
    warnings,
    userConfigVersion: userVersion,
    userConfigPath: configPath,
  }
}

function hooksFromConfig(value: TomlTable): HookConfiguration | undefined {
  const configured = value.hooks
  if (configured === undefined) return undefined
  if (!isTomlTable(configured)) {
    throw new ConfigurationError("hooks must be a table.")
  }
  const events = Object.values(HookEvent)
  const result: Partial<Record<HookEvent, readonly HookMatcherGroup[]>> = {}
  for (const [name, groups] of Object.entries(configured)) {
    if (!events.includes(name as HookEvent)) continue
    if (!Array.isArray(groups)) {
      throw new ConfigurationError(`hooks.${name} must be an array of tables.`)
    }
    result[name as HookEvent] = groups.map((group, groupIndex) => {
      if (!isTomlTable(group) || !Array.isArray(group.hooks)) {
        throw new ConfigurationError(
          `hooks.${name}[${String(groupIndex)}] must contain hooks.`,
        )
      }
      if (group.matcher !== undefined && typeof group.matcher !== "string") {
        throw new ConfigurationError(`hooks.${name}.matcher must be a string.`)
      }
      return {
        ...(group.matcher === undefined ? {} : { matcher: group.matcher }),
        hooks: group.hooks.map((handler, handlerIndex) =>
          hookHandlerFromConfig(
            handler,
            `${name}[${String(groupIndex)}].hooks[${String(handlerIndex)}]`,
          ),
        ),
      }
    })
  }
  return result
}

function hookHandlerFromConfig(value: unknown, path: string): HookHandler {
  if (!isTomlTable(value) || value.type !== "command") {
    throw new ConfigurationError(`hooks.${path} must be a command hook.`)
  }
  if (typeof value.command !== "string" || value.command.trim() === "") {
    throw new ConfigurationError(`hooks.${path}.command is required.`)
  }
  const timeoutMs = value.timeout_ms
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== "number" ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs <= 0)
  ) {
    throw new ConfigurationError(`hooks.${path}.timeout_ms is invalid.`)
  }
  if (value.async !== undefined && typeof value.async !== "boolean") {
    throw new ConfigurationError(`hooks.${path}.async must be a boolean.`)
  }
  if (
    value.trusted_hash !== undefined &&
    typeof value.trusted_hash !== "string"
  ) {
    throw new ConfigurationError(`hooks.${path}.trusted_hash must be a string.`)
  }
  return {
    type: "command",
    command: value.command,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(value.async === undefined ? {} : { async: value.async }),
    ...(value.trusted_hash === undefined
      ? {}
      : { trustedHash: value.trusted_hash }),
  }
}

function rolloutBudgetFromConfig(
  value: TomlTable,
): RolloutBudgetConfig | undefined {
  const features = value.features
  if (features === undefined) return undefined
  if (!isTomlTable(features))
    throw new ConfigurationError("features must be a table.")
  const config = features.rollout_budget
  if (config === undefined || config === false) return undefined
  if (!isTomlTable(config))
    throw new ConfigurationError(
      "features.rollout_budget must be a table with a limit when enabled.",
    )
  if (config.enabled === false) return undefined
  if (config.enabled !== true)
    throw new ConfigurationError(
      "features.rollout_budget.enabled must be a boolean.",
    )
  const allowed = new Set([
    "enabled",
    "limit_tokens",
    "reminder_at_remaining_tokens",
    "sampling_token_weight",
    "prefill_token_weight",
  ])
  for (const key of Object.keys(config)) {
    if (!allowed.has(key))
      throw new ConfigurationError(`Unknown rollout_budget field: ${key}`)
  }
  const limitTokens = config.limit_tokens
  if (
    typeof limitTokens !== "number" ||
    !Number.isSafeInteger(limitTokens) ||
    limitTokens <= 0
  ) {
    throw new ConfigurationError(
      "rollout_budget.limit_tokens must be a positive integer.",
    )
  }
  const thresholds = config.reminder_at_remaining_tokens
  if (
    !Array.isArray(thresholds) ||
    !thresholds.every(
      (value): value is number =>
        typeof value === "number" &&
        Number.isSafeInteger(value) &&
        value > 0 &&
        value < limitTokens,
    )
  ) {
    throw new ConfigurationError(
      "rollout_budget.reminder_at_remaining_tokens must contain positive integers below limit_tokens.",
    )
  }
  const samplingTokenWeight = config.sampling_token_weight ?? 1
  const prefillTokenWeight = config.prefill_token_weight ?? 1
  if (
    typeof samplingTokenWeight !== "number" ||
    !Number.isFinite(samplingTokenWeight) ||
    samplingTokenWeight < 0 ||
    typeof prefillTokenWeight !== "number" ||
    !Number.isFinite(prefillTokenWeight) ||
    prefillTokenWeight < 0
  ) {
    throw new ConfigurationError(
      "Rollout token weights must be finite and non-negative.",
    )
  }
  return {
    limitTokens,
    reminderAtRemainingTokens: thresholds,
    samplingTokenWeight,
    prefillTokenWeight,
  }
}

function shellEnvironmentPolicyFromConfig(
  value: TomlTable,
): Partial<ShellEnvironmentPolicy> | undefined {
  const configured = value.shell_environment_policy
  if (configured === undefined) return undefined
  if (!isTomlTable(configured)) {
    throw new ConfigurationError("shell_environment_policy must be a table.")
  }
  const allowedFields = new Set([
    "inherit",
    "ignore_default_excludes",
    "exclude",
    "set",
    "include_only",
  ])
  const unknownField = Object.keys(configured).find(
    (field) => !allowedFields.has(field),
  )
  if (unknownField !== undefined) {
    throw new ConfigurationError(
      `Unknown shell_environment_policy field: ${unknownField}`,
    )
  }
  const inherit = configured.inherit
  if (
    inherit !== undefined &&
    inherit !== "all" &&
    inherit !== "core" &&
    inherit !== "none"
  ) {
    throw new ConfigurationError(
      'shell_environment_policy.inherit must be "all", "core", or "none".',
    )
  }
  const ignoreDefaultExcludes = configured.ignore_default_excludes
  if (
    ignoreDefaultExcludes !== undefined &&
    typeof ignoreDefaultExcludes !== "boolean"
  ) {
    throw new ConfigurationError(
      "shell_environment_policy.ignore_default_excludes must be a boolean.",
    )
  }
  const exclude = stringArray(configured.exclude, "exclude")
  const includeOnly = stringArray(configured.include_only, "include_only")
  const set = configured.set
  if (set !== undefined && !isTomlTable(set)) {
    throw new ConfigurationError(
      "shell_environment_policy.set must be a table.",
    )
  }
  const environmentSet =
    set === undefined
      ? undefined
      : Object.fromEntries(
          Object.entries(set).map(([name, entry]) => {
            if (typeof entry !== "string") {
              throw new ConfigurationError(
                `shell_environment_policy.set.${name} must be a string.`,
              )
            }
            return [name, entry]
          }),
        )
  return {
    ...(inherit === undefined ? {} : { inherit }),
    ...(ignoreDefaultExcludes === undefined ? {} : { ignoreDefaultExcludes }),
    ...(exclude === undefined ? {} : { exclude }),
    ...(environmentSet === undefined ? {} : { set: environmentSet }),
    ...(includeOnly === undefined ? {} : { includeOnly }),
  }
}

function stringArray(
  value: unknown,
  field: "exclude" | "include_only",
): readonly string[] | undefined {
  if (value === undefined) return undefined
  if (
    !Array.isArray(value) ||
    !value.every((entry) => typeof entry === "string")
  ) {
    throw new ConfigurationError(
      `shell_environment_policy.${field} must be an array of strings.`,
    )
  }
  return value
}

function isTomlTable(value: unknown): value is TomlTable {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

async function baseInstructionsFromConfig(
  value: TomlTable,
  baseDirectory: string,
): Promise<string | undefined> {
  const configuredPath = value.model_instructions_file
  if (
    configuredPath !== undefined &&
    (typeof configuredPath !== "string" || configuredPath.trim() === "")
  ) {
    throw new ConfigurationError(
      "model_instructions_file must be a non-empty string.",
    )
  }
  if (typeof configuredPath === "string") {
    const path = isAbsolute(configuredPath)
      ? configuredPath
      : resolve(baseDirectory, configuredPath)
    let content: string
    try {
      content = await readFile(path, "utf8")
    } catch (cause) {
      if (
        !(cause instanceof Error) ||
        !("code" in cause) ||
        !["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EISDIR"].includes(
          String(cause.code),
        )
      )
        throw cause
      throw new ConfigurationError(
        `Failed to read model instructions file ${path}.`,
        { cause, path },
      )
    }
    const text = content.trim()
    if (text.length === 0) {
      throw new ConfigurationError(`Model instructions file is empty: ${path}.`)
    }
    return text
  }
  const instructions = value.instructions
  if (instructions === undefined) return undefined
  if (typeof instructions !== "string" || instructions.trim() === "") {
    throw new ConfigurationError("instructions must be a non-empty string.")
  }
  return instructions.trim()
}

function preferenceFromConfig(
  value: TomlTable,
): ApiUserModelPreference | undefined {
  const provider = value.provider
  const model = value.model
  if (provider === undefined && model === undefined) return undefined
  if (provider === undefined || model === undefined) {
    throw new ConfigurationError(
      "provider and model must be configured together.",
    )
  }
  if (
    typeof provider !== "string" ||
    typeof model !== "string" ||
    provider.trim() === "" ||
    model.trim() === ""
  ) {
    throw new ConfigurationError(
      "provider and model must be non-empty strings.",
    )
  }
  const effort = value.effort
  const speed = value.speed
  if (
    (effort !== undefined &&
      (typeof effort !== "string" || effort.trim() === "")) ||
    (speed !== undefined && (typeof speed !== "string" || speed.trim() === ""))
  ) {
    throw new ConfigurationError(
      "effort and speed must be non-empty when configured.",
    )
  }
  return {
    provider,
    model,
    ...(effort === undefined ? {} : { effort }),
    ...(speed === undefined ? {} : { speed }),
  }
}

function isMissingFile(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  )
}
