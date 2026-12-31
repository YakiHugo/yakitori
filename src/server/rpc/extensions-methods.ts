import { realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, resolve } from "node:path"
import {
  type ExtensionHookInput,
  type ExtensionSkillMcpDependency,
  type ExtensionSkillsListResponse,
  HookEvent,
} from "../../protocol/extensions.ts"
import { createSkillsLoader } from "../../runtime/extensions/skills.ts"
import { ApiErrorCode } from "../protocol.ts"
import { ConfigVersionConflictError } from "../user-config.ts"
import { readWorkspaceFile, WorkspaceError } from "../workspace.ts"
import { INTERNAL_ERROR, INVALID_PARAMS, METHOD_NOT_FOUND } from "./messages.ts"
import {
  adaptHandlerResult,
  invalidParams,
  isRecord,
  type RpcMethodContext,
  type RpcMethodDefinition,
  RpcMethodError,
  requireParamsRecord,
} from "./method-types.ts"

const hookEvents = new Set<string>(Object.values(HookEvent))

function unavailable(method: string): RpcMethodError {
  return new RpcMethodError(
    METHOD_NOT_FOUND,
    `${method} is not available on this server.`,
    { code: ApiErrorCode.NotFound },
  )
}

async function resolveScopeDirectory(
  params: Record<string, unknown>,
  context: RpcMethodContext,
): Promise<string | undefined> {
  const { sessionId, projectId, root } = params
  if (
    sessionId !== undefined &&
    (typeof sessionId !== "string" || sessionId.trim() === "")
  )
    throw invalidParams("Invalid sessionId.")
  if (sessionId !== undefined) {
    const summary = adaptHandlerResult(
      await context.handlers.readSessionSummary({ sessionId }),
    )
    return summary.workingDirectory
  }
  if (projectId !== undefined || root !== undefined) {
    if (
      typeof projectId !== "string" ||
      typeof root !== "string" ||
      !(await context.projectStore?.readProject(projectId))?.roots.includes(
        root,
      )
    )
      throw invalidParams("Invalid project root.")
    return root
  }
  return undefined
}

async function listExtensionSkills(
  context: RpcMethodContext,
  cwd: string | undefined,
): Promise<ExtensionSkillsListResponse> {
  if (!context.userConfig) throw unavailable("extensions/skills/list")
  const [snapshot, userSnapshot] = await Promise.all([
    context.userConfig.readSnapshot(cwd === undefined ? {} : { cwd }),
    context.userConfig.readSnapshot(),
  ])
  const userLayer = userSnapshot.layers.find((layer) => layer.source === "user")
  if (!userLayer) throw unavailable("extensions/skills/list")
  const discovered = await createSkillsLoader()({
    workingDirectory: cwd ?? homedir(),
    includeRepoSkills: cwd !== undefined,
    ...(cwd === undefined ? {} : { workspaceRoot: cwd }),
    ...(snapshot.configuration.projectRootMarkers === undefined
      ? {}
      : { projectRootMarkers: snapshot.configuration.projectRootMarkers }),
    ...(snapshot.configuration.skills === undefined
      ? {}
      : { configuration: snapshot.configuration.skills }),
  })
  const configuredServers = snapshot.configuration.mcpServers ?? {}
  const serverEntries = Object.entries(configuredServers)
  const resolveMcpDependencies = (
    skill: (typeof discovered.skills)[number],
  ): readonly ExtensionSkillMcpDependency[] =>
    (skill.dependencies?.tools ?? [])
      .filter((dep) => dep.type === "mcp")
      .map((dep) => {
        const matches = serverEntries.filter(
          ([name, config]) =>
            name === dep.value ||
            (dep.url !== undefined && "url" in config && config.url === dep.url),
        )
        const status: ExtensionSkillMcpDependency["status"] =
          matches.length === 0
            ? "missing"
            : matches.some(([, config]) => config.enabled !== false)
              ? "available"
              : "disabled"
        return {
          name: dep.value,
          ...(dep.url === undefined ? {} : { url: dep.url }),
          status,
        }
      })

  const rawSkillsTable = isRecord(userSnapshot.effective.skills)
    ? userSnapshot.effective.skills
    : undefined
  const extraPaths = Array.isArray(rawSkillsTable?.paths)
    ? rawSkillsTable.paths.filter(
        (entry): entry is string => typeof entry === "string",
      )
    : []

  return {
    skills: discovered.skills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      path: skill.path,
      scope: skill.scope,
      enabled: skill.enabled !== false,
      allowImplicitInvocation: skill.policy?.allowImplicitInvocation !== false,
      mcpDependencies: resolveMcpDependencies(skill),
    })),
    diagnostics: discovered.diagnostics,
    extraPaths,
    userConfigVersion: userLayer.version,
    userConfigPath: userLayer.path,
  }
}

async function resolveSkillConfigPath(
  raw: string,
  baseDirectory: string,
): Promise<string> {
  const expanded = raw.startsWith("~/")
    ? resolve(homedir(), raw.slice(2))
    : resolve(baseDirectory, raw)
  try {
    return await realpath(expanded)
  } catch {
    return expanded
  }
}

function parseHookInput(value: unknown): ExtensionHookInput {
  if (!isRecord(value)) throw invalidParams("hook must be an object.")
  if (typeof value.event !== "string" || !hookEvents.has(value.event))
    throw invalidParams("hook.event is invalid.")
  if (typeof value.command !== "string" || value.command.trim() === "")
    throw invalidParams("hook.command is required.")
  let matcher: string | undefined
  if (value.matcher !== undefined) {
    if (typeof value.matcher !== "string")
      throw invalidParams("hook.matcher must be a string.")
    const trimmed = value.matcher.trim()
    if (trimmed !== "") {
      try {
        new RegExp(trimmed)
      } catch {
        throw invalidParams("hook.matcher must be a valid regular expression.")
      }
      matcher = trimmed
    }
  }
  let timeoutMs: number | undefined
  if (value.timeoutMs !== undefined) {
    if (
      typeof value.timeoutMs !== "number" ||
      !Number.isSafeInteger(value.timeoutMs) ||
      value.timeoutMs <= 0
    )
      throw invalidParams("hook.timeoutMs must be a positive integer.")
    timeoutMs = value.timeoutMs
  }
  if (value.async !== undefined && typeof value.async !== "boolean")
    throw invalidParams("hook.async must be a boolean.")
  return {
    event: value.event as HookEvent,
    ...(matcher === undefined ? {} : { matcher }),
    command: value.command.trim(),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(value.async === undefined ? {} : { async: value.async }),
  }
}

function rawHookState(
  effective: Readonly<Record<string, unknown>>,
  key: string,
): Readonly<{ enabled?: boolean; trusted_hash?: string }> | undefined {
  const hooksTable = isRecord(effective.hooks) ? effective.hooks : undefined
  const stateTable = isRecord(hooksTable?.state) ? hooksTable.state : undefined
  const entry = stateTable?.[key]
  if (!isRecord(entry)) return undefined
  return {
    ...(typeof entry.enabled === "boolean" ? { enabled: entry.enabled } : {}),
    ...(typeof entry.trusted_hash === "string"
      ? { trusted_hash: entry.trusted_hash }
      : {}),
  }
}

function requireUserVersion(record: Record<string, unknown>): string {
  const { expectedUserVersion } = record
  if (typeof expectedUserVersion !== "string" || !expectedUserVersion)
    throw invalidParams("expectedUserVersion is required.")
  return expectedUserVersion
}

export const extensionsMethods: readonly RpcMethodDefinition[] = [
  {
    method: "extensions/skills/list",
    scope: () => ({ kind: "globalSharedRead", name: "config" }),
    async invoke(params, context) {
      const record = requireParamsRecord(params ?? {}, "extensions/skills/list")
      const cwd = await resolveScopeDirectory(record, context)
      return { result: await listExtensionSkills(context, cwd) }
    },
  },
  {
    method: "extensions/skills/read",
    scope: () => ({ kind: "globalSharedRead", name: "config" }),
    async invoke(params, context) {
      const record = requireParamsRecord(params, "extensions/skills/read")
      const cwd = await resolveScopeDirectory(record, context)
      const { path, offset, limit } = record
      if (
        typeof path !== "string" ||
        !isAbsolute(path) ||
        basename(path) !== "SKILL.md"
      )
        throw invalidParams("path must be an absolute SKILL.md path.")
      if (
        (offset !== undefined &&
          (typeof offset !== "number" ||
            !Number.isSafeInteger(offset) ||
            offset < 1)) ||
        (limit !== undefined &&
          (typeof limit !== "number" ||
            !Number.isSafeInteger(limit) ||
            limit < 1 ||
            limit > 1000))
      )
        throw invalidParams("offset and limit must be valid positive integers.")
      const inventory = await listExtensionSkills(context, cwd)
      if (!inventory.skills.some((skill) => skill.path === path))
        throw new RpcMethodError(
          INVALID_PARAMS,
          "Skill is not available in this scope.",
          { code: ApiErrorCode.InvalidInput },
        )
      try {
        const result = await readWorkspaceFile({
          cwd: dirname(path),
          path: "SKILL.md",
          ...(offset === undefined ? {} : { offset }),
          ...(limit === undefined ? {} : { limit }),
        })
        return { result }
      } catch (error) {
        if (error instanceof WorkspaceError)
          throw new RpcMethodError(
            error.code === "invalid_input" ? INVALID_PARAMS : INTERNAL_ERROR,
            error.message,
            { code: error.code },
          )
        throw error
      }
    },
  },
  {
    method: "extensions/skills/toggle",
    scope: () => ({ kind: "global", name: "config" }),
    async invoke(params, context) {
      if (!context.userConfig) throw unavailable("extensions/skills/toggle")
      const record = requireParamsRecord(params, "extensions/skills/toggle")
      const cwd = await resolveScopeDirectory(record, context)
      const { path, enabled } = record
      const expectedUserVersion = requireUserVersion(record)
      if (typeof path !== "string" || !isAbsolute(path))
        throw invalidParams("path must be an absolute skill path.")
      if (typeof enabled !== "boolean")
        throw invalidParams("enabled must be a boolean.")
      const inventory = await listExtensionSkills(context, cwd)
      if (!inventory.skills.some((skill) => skill.path === path))
        throw invalidParams("Skill is not available in this scope.")
      const canonical = await realpath(path).catch(() => path)
      const userSnapshot = await context.userConfig.readSnapshot()
      const userLayer = userSnapshot.layers.find((l) => l.source === "user")
      if (!userLayer) throw unavailable("extensions/skills/toggle")
      const userDir = dirname(userLayer.path)
      const rawSkills = isRecord(userSnapshot.effective.skills)
        ? userSnapshot.effective.skills
        : undefined
      const existing = Array.isArray(rawSkills?.config) ? rawSkills.config : []
      const nextRules: Record<string, unknown>[] = []
      let updated = false
      for (const item of existing) {
        if (!isRecord(item) || typeof item.enabled !== "boolean") continue
        if (typeof item.path === "string") {
          const resolved = await resolveSkillConfigPath(item.path, userDir)
          if (resolved === canonical) {
            if (!updated) {
              nextRules.push({ path: canonical, enabled })
              updated = true
            }
            continue
          }
          nextRules.push({ path: item.path, enabled: item.enabled })
        } else if (typeof item.name === "string") {
          nextRules.push({ name: item.name, enabled: item.enabled })
        }
      }
      if (!updated) nextRules.push({ path: canonical, enabled })
      await context.userConfig.writeValue({
        keyPath: ["skills", "config"],
        value: nextRules,
        expectedVersion: expectedUserVersion,
      })
      return { result: await listExtensionSkills(context, cwd) }
    },
  },
  {
    method: "extensions/skills/paths/write",
    scope: () => ({ kind: "global", name: "config" }),
    async invoke(params, context) {
      if (!context.userConfig)
        throw unavailable("extensions/skills/paths/write")
      const record = requireParamsRecord(
        params,
        "extensions/skills/paths/write",
      )
      const cwd = await resolveScopeDirectory(record, context)
      const expectedUserVersion = requireUserVersion(record)
      if (
        !Array.isArray(record.paths) ||
        !record.paths.every(
          (entry) => typeof entry === "string" && entry.trim() !== "",
        )
      )
        throw invalidParams("paths must be an array of non-empty strings.")
      const paths = [
        ...new Set(record.paths.map((entry: string) => entry.trim())),
      ]
      await context.userConfig.writeValue({
        keyPath: ["skills", "paths"],
        value: paths,
        expectedVersion: expectedUserVersion,
      })
      return { result: await listExtensionSkills(context, cwd) }
    },
  },
  {
    method: "extensions/hooks/list",
    scope: () => ({ kind: "globalSharedRead", name: "config" }),
    async invoke(params, context) {
      if (!context.userConfig) throw unavailable("extensions/hooks/list")
      const record = requireParamsRecord(params ?? {}, "extensions/hooks/list")
      const cwd = await resolveScopeDirectory(record, context)
      return {
        result: await context.userConfig.inspectHooks(
          cwd === undefined ? {} : { cwd },
        ),
      }
    },
  },
  {
    method: "extensions/hooks/state/write",
    scope: () => ({ kind: "global", name: "config" }),
    async invoke(params, context) {
      if (!context.userConfig) throw unavailable("extensions/hooks/state/write")
      const record = requireParamsRecord(params, "extensions/hooks/state/write")
      const cwd = await resolveScopeDirectory(record, context)
      const expectedUserVersion = requireUserVersion(record)
      const { key, expectedHash, trusted, enabled } = record
      if (typeof key !== "string" || !key.trim())
        throw invalidParams("key is required.")
      if (trusted !== undefined && typeof trusted !== "boolean")
        throw invalidParams("trusted must be a boolean.")
      if (enabled !== undefined && typeof enabled !== "boolean")
        throw invalidParams("enabled must be a boolean.")
      if (expectedHash !== undefined && typeof expectedHash !== "string")
        throw invalidParams("expectedHash must be a string.")
      if (trusted === undefined && enabled === undefined)
        throw invalidParams("Provide trusted or enabled.")

      const inspected = await context.userConfig.inspectHooks(
        cwd === undefined ? {} : { cwd },
      )
      const hook = inspected.hooks.find((entry) => entry.key === key)
      if (!hook)
        throw new RpcMethodError(INVALID_PARAMS, "Hook was not found.", {
          code: ApiErrorCode.NotFound,
        })
      if (trusted === true && expectedHash !== hook.currentHash) {
        throw new RpcMethodError(
          INTERNAL_ERROR,
          "Hook definition changed since review. Reload before trusting.",
          { code: ApiErrorCode.Conflict },
        )
      }
      const userSnapshot = await context.userConfig.readSnapshot()
      const existing = rawHookState(userSnapshot.effective, key)
      const nextEnabled = enabled ?? existing?.enabled ?? hook.enabled
      const nextTrustedHash =
        trusted === true
          ? hook.currentHash
          : trusted === false
            ? undefined
            : (existing?.trusted_hash ??
              (hook.trustStatus === "trusted" ? hook.currentHash : undefined))
      await context.userConfig.writeValue({
        keyPath: ["hooks", "state", key],
        value: {
          enabled: nextEnabled,
          ...(nextTrustedHash === undefined
            ? {}
            : { trusted_hash: nextTrustedHash }),
        },
        expectedVersion: expectedUserVersion,
      })
      return {
        result: await context.userConfig.inspectHooks(
          cwd === undefined ? {} : { cwd },
        ),
      }
    },
  },
  {
    method: "extensions/hooks/save",
    scope: () => ({ kind: "global", name: "config" }),
    async invoke(params, context) {
      if (!context.userConfig) throw unavailable("extensions/hooks/save")
      const record = requireParamsRecord(params, "extensions/hooks/save")
      const cwd = await resolveScopeDirectory(record, context)
      const expectedUserVersion = requireUserVersion(record)
      const { previousKey } = record
      if (previousKey !== undefined && typeof previousKey !== "string")
        throw invalidParams("previousKey must be a string.")
      const hook = parseHookInput(record.hook)
      const scope = cwd === undefined ? {} : { cwd }
      const inspected = await context.userConfig.inspectHooks(scope)
      if (inspected.userConfigVersion !== expectedUserVersion)
        throw new ConfigVersionConflictError()
      const previous = inspected.hooks.find((entry) => entry.key === previousKey)
      if (previousKey !== undefined && previous?.source !== "user")
        throw invalidParams("Only user-configured hooks can be edited here.")
      await context.userConfig.writeHook({
        expectedVersion: expectedUserVersion,
        ...(previous ? { previous } : {}),
        hook,
      })
      return { result: await context.userConfig.inspectHooks(scope) }
    },
  },
  {
    method: "extensions/hooks/remove",
    scope: () => ({ kind: "global", name: "config" }),
    async invoke(params, context) {
      if (!context.userConfig) throw unavailable("extensions/hooks/remove")
      const record = requireParamsRecord(params, "extensions/hooks/remove")
      const cwd = await resolveScopeDirectory(record, context)
      const expectedUserVersion = requireUserVersion(record)
      const { key } = record
      if (typeof key !== "string" || !key.trim())
        throw invalidParams("key is required.")
      const scope = cwd === undefined ? {} : { cwd }
      const inspected = await context.userConfig.inspectHooks(scope)
      if (inspected.userConfigVersion !== expectedUserVersion)
        throw new ConfigVersionConflictError()
      const hook = inspected.hooks.find((entry) => entry.key === key)
      if (!hook)
        throw new RpcMethodError(INVALID_PARAMS, "Hook was not found.", {
          code: ApiErrorCode.NotFound,
        })
      if (hook.source !== "user")
        throw invalidParams("Only user-configured hooks can be removed here.")
      await context.userConfig.writeHook({
        previous: hook,
        expectedVersion: expectedUserVersion,
      })
      return { result: await context.userConfig.inspectHooks(scope) }
    },
  },
]
