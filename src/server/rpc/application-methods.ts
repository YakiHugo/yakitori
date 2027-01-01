import { lstat, mkdir, realpath, rmdir, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, normalize } from "node:path"
import { isYakitoriError, YakitoriErrorCode } from "../../kernel/index.ts"
import type {
  ProjectChangedNotification,
  ProjectChangeType,
  ProjectCreateParams,
  ProjectListParams,
  ProjectMoveParams,
  ProjectUpdateParams,
  SessionActivityResponse,
  SessionExecResponse,
  SessionInputStatusResponse,
  SessionOpenParams,
  SessionUnsubscribeParams,
  SidebarChangedNotification,
} from "../../protocol/rpc-methods.ts"
import {
  CLIENT_STATE_MAX_BATCH_SIZE,
  CLIENT_STATE_MAX_KEY_LENGTH,
  CLIENT_STATE_MAX_VALUE_LENGTH,
  type ClientStateWriteParams,
} from "../../protocol/client-state.ts"
import {
  clientStateChangedMethod,
  projectChangedMethod,
  sidebarChangedMethod,
} from "../../protocol/rpc-wire.ts"
import type { SessionTurnsResponse } from "../../protocol/session-turns.ts"
import type { SessionSidebar } from "../../protocol/sidebar.ts"
import {
  defaultProjectsDirectory,
  isProjectFolderName,
} from "../../shared/project-folder.ts"
import {
  createSkillsLoader,
  type SkillMetadata,
} from "../../runtime/extensions/skills.ts"
import type { ApplicationResult } from "../application-result.ts"
import type { QueuedInput } from "../input-queue.ts"
import {
  type ApiAdmitInputResponse,
  type ApiCancelInputResponse,
  type ApiCancelTurnResponse,
  type ApiClearGoalResponse,
  type ApiCompactSessionResponse,
  type ApiCreateProjectResponse,
  type ApiCreateSessionResponse,
  type ApiDeleteSessionResponse,
  ApiErrorCode,
  type ApiListAgentsResponse,
  type ApiListProjectsResponse,
  type ApiListSkillsResponse,
  type ApiReadGoalResponse,
  type ApiReadSessionResponse,
  type ApiReadUsageResponse,
  type ApiResumeTurnResponse,
  type ApiRevertSessionResponse,
  type ApiSearchSessionOccurrencesResponse,
  type ApiServerDiagnostics,
  type ApiSessionSummary,
  type ApiSetGoalResponse,
  type ApiSteerInputResponse,
  type ApiUpdateProjectResponse,
  type ApiUpdateUserModelPreferenceResponse,
} from "../protocol.ts"
import type { ServerHandlers } from "../session-handler-contract.ts"
import {
  InvalidProjectCursorError,
  isGeneratedProjectId,
  ProjectMoveOutcome,
  type ProjectStore,
} from "../sqlite-project-store.ts"
import { requireUserModelPreference } from "../user-model-preference.ts"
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
import type { RequestSerializationScope } from "./serialization.ts"

function parseSessionOpenParams(params: unknown): SessionOpenParams {
  const record = requireParamsRecord(params, "session/open")
  const sessionId = record.sessionId
  if (typeof sessionId !== "string" || sessionId.trim() === "") {
    throw invalidParams("sessionId must be a non-empty string.")
  }
  return { sessionId }
}

function parseSessionUnsubscribeParams(
  params: unknown,
): SessionUnsubscribeParams {
  const record = requireParamsRecord(params, "session/unsubscribe")
  const sessionId = record.sessionId
  if (typeof sessionId !== "string" || sessionId.trim() === "") {
    throw invalidParams("sessionId must be a non-empty string.")
  }
  return { sessionId }
}

function parseProjectListParams(params: unknown): ProjectListParams {
  // Missing params are an empty page request, matching workbench/list.
  const record = requireParamsRecord(params ?? {}, "project/list")
  const cursor = record.cursor
  if (cursor !== undefined && typeof cursor !== "string") {
    throw invalidParams("cursor must be a string.")
  }
  const limit = record.limit
  if (
    limit !== undefined &&
    (typeof limit !== "number" ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 100)
  ) {
    throw invalidParams("limit must be an integer from 1 to 100.")
  }
  return {
    ...(cursor === undefined ? {} : { cursor }),
    ...(limit === undefined ? {} : { limit }),
  }
}

function parseProjectIdParams(
  params: unknown,
  method: string,
): Readonly<{ projectId: string }> {
  const record = requireParamsRecord(params, method)
  const projectId = record.projectId
  if (typeof projectId !== "string" || projectId.trim() === "") {
    throw invalidParams("projectId must be a non-empty string.")
  }
  return { projectId }
}

function parseProjectCreateParams(params: unknown): ProjectCreateParams {
  const record = requireParamsRecord(params, "project/create")
  const { roots, name, idempotencyKey } = record
  if (name !== undefined && typeof name !== "string") {
    throw invalidParams("name must be a string.")
  }
  if (roots === undefined && idempotencyKey === undefined) {
    if (!name || !isProjectFolderName(name.trim()))
      throw invalidParams(
        "Enter a valid folder name or choose a source folder.",
      )
    return { name: name.trim() }
  }
  if (
    !Array.isArray(roots) ||
    roots.length === 0 ||
    !roots.every((root) => typeof root === "string" && root.trim() !== "")
  ) {
    throw invalidParams("roots must be a non-empty array of absolute paths.")
  }
  if (idempotencyKey !== undefined && typeof idempotencyKey !== "string") {
    throw invalidParams("idempotencyKey must be a string.")
  }
  return {
    roots: roots as string[],
    ...(name === undefined ? {} : { name: name.trim() }),
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  }
}

function parseProjectUpdateParams(params: unknown): ProjectUpdateParams {
  const { projectId } = parseProjectIdParams(params, "project/update")
  const record = requireParamsRecord(params, "project/update")
  const name = record.name
  if (name !== undefined && (typeof name !== "string" || name.trim() === "")) {
    throw invalidParams("name must be a non-empty string.")
  }
  const roots = record.roots
  if (
    roots !== undefined &&
    (!Array.isArray(roots) ||
      roots.length === 0 ||
      !roots.every((root) => typeof root === "string" && root.trim() !== ""))
  ) {
    throw invalidParams("roots must be a non-empty array of absolute paths.")
  }
  const metadata = record.metadata
  if (metadata !== undefined && !isStringRecord(metadata)) {
    throw invalidParams("metadata must be an object with string values.")
  }
  const pinned = record.pinned
  if (pinned !== undefined && typeof pinned !== "boolean") {
    throw invalidParams("pinned must be a boolean.")
  }
  return {
    projectId,
    ...(name === undefined ? {} : { name: name.trim() }),
    ...(roots === undefined ? {} : { roots: roots as string[] }),
    ...(metadata === undefined ? {} : { metadata }),
    ...(pinned === undefined ? {} : { pinned }),
  }
}

function parseProjectMoveParams(params: unknown): ProjectMoveParams {
  const { projectId } = parseProjectIdParams(params, "project/move")
  const record = requireParamsRecord(params, "project/move")
  const toPosition = record.toPosition
  if (
    typeof toPosition !== "number" ||
    !Number.isInteger(toPosition) ||
    toPosition < 0
  ) {
    throw invalidParams("toPosition must be a non-negative integer.")
  }
  return { projectId, toPosition }
}

function isStringRecord(
  value: unknown,
): value is Readonly<Record<string, string>> {
  return (
    isRecord(value) &&
    Object.values(value).every((entry) => typeof entry === "string")
  )
}

// Logical dedupe first, then a realpath pass: distinct paths that resolve to
// the same directory are rejected (Codex validate_roots). Roots that do not
// exist keep their logical path — canonicalization is best-effort.
async function canonicalizeProjectRoots(
  roots: readonly string[],
): Promise<string[]> {
  const logical = new Set<string>()
  const canonical = new Set<string>()
  const result: string[] = []
  for (const root of roots) {
    if (!isAbsolute(root)) {
      throw invalidParams(`Project root must be an absolute path: ${root}`)
    }
    const normalized = normalize(root)
    if (logical.has(normalized)) {
      throw invalidParams(`Duplicate project root: ${normalized}`)
    }
    logical.add(normalized)
    let resolved: string | undefined
    try {
      resolved = await realpath(normalized)
    } catch {
      resolved = undefined
    }
    if (resolved !== undefined) {
      if (canonical.has(resolved)) {
        throw invalidParams(`Duplicate resolved project root: ${normalized}`)
      }
      canonical.add(resolved)
    }
    result.push(normalized)
  }
  return result
}

async function createDefaultProjectFolder(name: string): Promise<string> {
  const unavailable = "Cannot create a folder here. Choose a source folder."
  try {
    const parent = join(await realpath(homedir()), defaultProjectsDirectory)
    await mkdir(parent, { recursive: true, mode: 0o700 })
    if (!(await lstat(parent)).isDirectory()) throw invalidParams(unavailable)

    // Non-recursive mkdir claims the leaf atomically, even when a file or
    // symlink occupies the name. Bound retries on the global projects queue.
    for (let index = 1; index <= 100; index++) {
      const folder = join(parent, index === 1 ? name : `${name}-${index}`)
      try {
        await mkdir(folder, { mode: 0o700 })
        return folder
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      }
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENAMETOOLONG")
      throw invalidParams("Use a shorter project name.")
    if (["EACCES", "EPERM", "EROFS", "EEXIST", "ENOTDIR"].includes(code ?? ""))
      throw invalidParams(unavailable)
    throw error
  }
  throw invalidParams("Choose a different project name or a source folder.")
}

async function createProject(
  store: ProjectStore,
  request: ProjectCreateParams,
) {
  if (request.roots !== undefined) {
    const roots = await canonicalizeProjectRoots(request.roots)
    return store.createProject({
      ...request,
      name: request.name ?? basename(roots[0] ?? ""),
      roots,
    })
  }

  const folder = await createDefaultProjectFolder(request.name)
  try {
    return await store.createProject({ name: request.name, roots: [folder] })
  } catch (error) {
    // Never remove files that appeared between allocation and a failed save.
    await rmdir(folder).catch((cleanup: NodeJS.ErrnoException) => {
      if (cleanup.code !== "ENOTEMPTY" && cleanup.code !== "ENOENT")
        throw new AggregateError([error, cleanup], "Project rollback failed.")
    })
    throw error
  }
}

function requireProjectStore(context: RpcMethodContext, method: string) {
  if (context.projectStore === undefined) throw unavailable(method)
  return context.projectStore
}

async function configProjectWrite(
  context: RpcMethodContext,
  method: string,
  record: Record<string, unknown>,
) {
  if (
    typeof record.projectId !== "string" ||
    typeof record.expectedUserVersion !== "string" ||
    typeof record.cwd !== "string" ||
    !record.cwd
  )
    throw invalidParams(
      "Project edits require a project, root and user configuration version.",
    )
  const selected = await requireProjectStore(context, method).readProject(
    record.projectId,
  )
  if (!selected?.roots.includes(record.cwd))
    throw invalidParams(
      "The selected directory is not a registered project root.",
    )
  return {
    cwd: record.cwd,
    project: { expectedUserVersion: record.expectedUserVersion },
  }
}

function projectNotFound(projectId: string): RpcMethodError {
  return new RpcMethodError(
    INTERNAL_ERROR,
    `Project ${projectId} was not found.`,
    { code: ApiErrorCode.NotFound, details: { projectId } },
  )
}

// Store failures map onto the same wire shape as adaptHandlerResult: input
// and cursor problems are INVALID_PARAMS, everything else keeps its
// ApiErrorCode in error.data under INTERNAL_ERROR.
function mapProjectStoreError(error: unknown): never {
  if (error instanceof InvalidProjectCursorError) {
    throw new RpcMethodError(INVALID_PARAMS, error.message, {
      code: ApiErrorCode.InvalidCursor,
    })
  }
  if (isYakitoriError(error)) {
    if (error.code === YakitoriErrorCode.InvalidArgument) {
      throw new RpcMethodError(INVALID_PARAMS, error.message, {
        code: ApiErrorCode.InvalidInput,
        ...(error.details === undefined ? {} : { details: error.details }),
      })
    }
    if (error.code === YakitoriErrorCode.InvalidState) {
      throw new RpcMethodError(INTERNAL_ERROR, error.message, {
        code: ApiErrorCode.Conflict,
        ...(error.details === undefined ? {} : { details: error.details }),
      })
    }
  }
  throw error
}

function notifyProjectChanged(
  context: RpcMethodContext,
  projectId: string,
  changeType: ProjectChangeType,
): () => Promise<void> {
  return async () => {
    context.broadcastNotification(projectChangedMethod, {
      projectId,
      changeType,
    } satisfies ProjectChangedNotification)
  }
}

function unavailable(method: string): RpcMethodError {
  return new RpcMethodError(
    METHOD_NOT_FOUND,
    `${method} is not available on this server.`,
    { code: ApiErrorCode.NotFound },
  )
}

function sessionScope(
  params: unknown,
  kind: "session" | "sessionSharedRead" = "session",
): RequestSerializationScope {
  // The scope key is derived before handler-side validation; malformed params
  // share an inert key and the handler rejects them with invalid_input.
  const sessionId =
    isRecord(params) && typeof params.sessionId === "string"
      ? params.sessionId
      : ""
  return { kind, sessionId }
}

function sessionSharedReadScope(params: unknown): RequestSerializationScope {
  return sessionScope(params, "sessionSharedRead")
}

function handlerEntry<TResult>(
  method: string,
  scope: (params: unknown) => RequestSerializationScope | undefined,
  call: (
    handlers: ServerHandlers,
    params: unknown,
  ) => Promise<ApplicationResult<TResult>>,
  changesSidebar = false,
): RpcMethodDefinition {
  return {
    method,
    scope,
    invoke: async (params, context) => {
      const result = adaptHandlerResult(await call(context.handlers, params))
      if (changesSidebar)
        context.broadcastNotification(sidebarChangedMethod, {})
      return { result }
    },
  }
}

function skillOwner(
  params: Record<string, unknown>,
):
  | { sessionId: string; projectId?: never }
  | { sessionId?: never; projectId: string } {
  const { sessionId, projectId } = params
  if (
    (sessionId !== undefined &&
      (typeof sessionId !== "string" || sessionId.trim() === "")) ||
    (projectId !== undefined &&
      (typeof projectId !== "string" || !isGeneratedProjectId(projectId)))
  )
    throw invalidParams("sessionId or projectId is invalid.")
  if ((sessionId !== undefined) === (projectId !== undefined))
    throw invalidParams("Provide one sessionId or projectId.")
  return sessionId === undefined
    ? { projectId: projectId as string }
    : { sessionId: sessionId as string }
}

async function discoverProjectSkills(
  context: RpcMethodContext,
  projectId: string,
): Promise<readonly SkillMetadata[]> {
  const store = requireProjectStore(context, "session/skills")
  if (!context.userConfig) throw unavailable("session/skills")
  const project = await store.readProject(projectId)
  const root = project?.roots[0]
  if (!root) throw projectNotFound(projectId)
  const snapshot = await context.userConfig.readSnapshot({ cwd: root })
  const configuration = snapshot.configuration
  const discovered = await createSkillsLoader()({
    workingDirectory: root,
    workspaceRoot: root,
    ...(configuration.projectRootMarkers === undefined
      ? {}
      : { projectRootMarkers: configuration.projectRootMarkers }),
    ...(configuration.skills === undefined
      ? {}
      : { configuration: configuration.skills }),
  })
  return discovered.skills.filter((skill) => skill.enabled !== false)
}

export const applicationMethods: readonly RpcMethodDefinition[] = [
  {
    method: "server/ping",
    shutdownContinuation: true,
    scope: () => undefined,
    async invoke() {
      return { result: {} }
    },
  },
  {
    method: "server/diagnostics",
    experimental: true,
    scope: () => undefined,
    async invoke(_params, context) {
      const memory = process.memoryUsage()
      return {
        result: {
          process: {
            id: process.pid,
            uptimeSeconds: process.uptime(),
            residentMemoryBytes: memory.rss,
            heapUsedBytes: memory.heapUsed,
          },
          ...context.diagnostics(),
        } satisfies ApiServerDiagnostics,
      }
    },
  },
  handlerEntry(
    "session/sideAnchor",
    sessionSharedReadScope,
    (handlers, params) => handlers.sideAnchor(params),
  ),
  handlerEntry(
    "session/forkSide",
    () => undefined,
    (handlers, params) => handlers.forkSide(params),
  ),
  handlerEntry(
    "session/listSideChats",
    sessionSharedReadScope,
    (handlers, params) => handlers.listSideChats(params),
  ),
  handlerEntry(
    "session/promote",
    sessionScope,
    (handlers, params) => handlers.promoteSession(params),
    true,
  ),
  handlerEntry<SessionSidebar>(
    "sidebar/read",
    () => undefined,
    (handlers) => handlers.readSidebar(),
  ),
  handlerEntry<ApiReadUsageResponse>(
    "usage/read",
    () => ({ kind: "globalSharedRead", name: "usage" }),
    (handlers, params) => handlers.readUsage(params),
  ),
  handlerEntry(
    "usage/refreshPricing",
    () => ({ kind: "global", name: "usage" }),
    (handlers) => handlers.refreshUsagePricing(),
  ),
  ...(["read", "set", "clear"] as const).map(
    (action): RpcMethodDefinition => ({
      method: `goal/${action}`,
      scope: action === "read" ? sessionSharedReadScope : sessionScope,
      async invoke(params, context) {
        if (!context.goals) throw unavailable(`goal/${action}`)
        const response = await context.goals[action](params)
        return {
          result: adaptHandlerResult<
            ApiReadGoalResponse | ApiSetGoalResponse | ApiClearGoalResponse
          >(response),
        }
      },
    }),
  ),
  {
    method: "sidebar/update",
    scope: (params) =>
      isRecord(params) &&
      (params.type === "session" || params.type === "move-session")
        ? sessionScope(params)
        : { kind: "global", name: "sidebar" },
    async invoke(params, context) {
      if (
        isRecord(params) &&
        params.type === "session" &&
        typeof params.sessionId === "string" &&
        params.archived === true &&
        params.title === undefined &&
        params.sectionId === undefined &&
        context.engines?.hasSession(params.sessionId)
      ) {
        context.engines.requestArchive(params.sessionId)
        return {
          result: adaptHandlerResult(await context.handlers.readSidebar()),
        }
      }
      const result = adaptHandlerResult(
        await context.handlers.updateSidebar(params),
      )
      if (
        isRecord(params) &&
        typeof params.sessionId === "string" &&
        context.engines?.hasSession(params.sessionId)
      )
        context.engines.catalogChanged(params.sessionId)
      context.broadcastNotification(sidebarChangedMethod, {
        sidebar: result,
        ...(isRecord(params) &&
        (params.type === "session" || params.type === "move-session") &&
        typeof params.sessionId === "string"
          ? { sessionId: params.sessionId }
          : {}),
      } satisfies SidebarChangedNotification)
      return { result }
    },
  },
  handlerEntry(
    "workbench/list",
    () => undefined,
    (handlers, params) => handlers.listWorkbench(params),
  ),
  handlerEntry(
    "workbench/search",
    () => undefined,
    (handlers, params) => handlers.searchWorkbench(params),
  ),
  handlerEntry<ApiListAgentsResponse>(
    "agent/list",
    sessionScope,
    (handlers, params) => handlers.listAgents(params),
  ),
  handlerEntry<ApiSearchSessionOccurrencesResponse>(
    "session/searchOccurrences",
    sessionScope,
    (handlers, params) => handlers.searchSessionOccurrences(params),
  ),
  handlerEntry<ApiCreateSessionResponse>(
    "session/create",
    // Unserialized, mirroring Codex's thread/start.
    () => undefined,
    (handlers, params) => handlers.createSession(params),
    true,
  ),
  handlerEntry<ApiReadSessionResponse>(
    "session/read",
    sessionScope,
    (handlers, params) => handlers.readSession(params),
  ),
  handlerEntry<ApiSessionSummary>(
    "session/summary",
    sessionSharedReadScope,
    (handlers, params) => handlers.readSessionSummary(params),
  ),
  handlerEntry("session/mateMode", sessionScope, (handlers, params) =>
    handlers.mateMode(params),
  ),
  handlerEntry<SessionInputStatusResponse>(
    "session/input/status",
    // Recovery reads may catch up the selected projection. They must not hold
    // the Session command queue or delay opening its current display window.
    () => undefined,
    (handlers, params) => handlers.readInputStatus(params),
  ),
  handlerEntry<SessionTurnsResponse>(
    "session/turns/list",
    sessionSharedReadScope,
    (handlers, params) => handlers.listCompletedTurns(params),
  ),
  handlerEntry<SessionActivityResponse>(
    "session/turn/activity",
    () => undefined,
    (handlers, params) => handlers.readDisplayActivity(params),
  ),
  handlerEntry(
    "session/visualization/read",
    sessionSharedReadScope,
    (handlers, params) => handlers.readVisualization(params),
  ),
  handlerEntry(
    "session/visualization/update",
    sessionScope,
    (handlers, params) => handlers.updateVisualization(params),
  ),
  {
    method: "session/skills",
    scope: sessionSharedReadScope,
    async invoke(params, context) {
      const owner = skillOwner(requireParamsRecord(params, "session/skills"))
      if (owner.projectId === undefined)
        return {
          result: adaptHandlerResult(
            await context.handlers.listSkills({ sessionId: owner.sessionId }),
          ),
        }
      const skills = await discoverProjectSkills(context, owner.projectId)
      return {
        result: {
          skills: skills.map(({ name, description, path, scope }) => ({
            name,
            description,
            path,
            scope,
          })),
        } satisfies ApiListSkillsResponse,
      }
    },
  },
  {
    method: "session/skill/read",
    scope: sessionScope,
    async invoke(params, context) {
      const record = requireParamsRecord(params, "session/skill/read")
      const owner = skillOwner(record)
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
      let skills: readonly { path: string }[]
      if (owner.projectId === undefined) {
        skills = adaptHandlerResult(
          await context.handlers.listSkills({ sessionId: owner.sessionId }),
        ).skills
      } else {
        skills = await discoverProjectSkills(context, owner.projectId)
      }
      if (!skills.some((skill) => skill.path === path))
        throw new RpcMethodError(
          INVALID_PARAMS,
          "Skill is not available in this conversation or project.",
          {
            code: "invalid_input",
          },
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
        const code = (error as NodeJS.ErrnoException).code
        if (code === "ENOENT" || code === "ENOTDIR")
          throw new RpcMethodError(
            INTERNAL_ERROR,
            "Skill file does not exist.",
            {
              code: "not_found",
            },
          )
        if (code === "EACCES" || code === "EPERM")
          throw new RpcMethodError(
            INTERNAL_ERROR,
            "Skill file cannot be accessed.",
            {
              code: "forbidden",
            },
          )
        throw error
      }
    },
  },
  handlerEntry<ApiDeleteSessionResponse>(
    "session/close",
    sessionScope,
    (handlers, params) => handlers.closeSession(params),
  ),
  {
    method: "session/delete",
    scope: sessionScope,
    async invoke(params, context) {
      const result = adaptHandlerResult(
        await context.handlers.deleteSession(params),
      )
      context.broadcastNotification(sidebarChangedMethod, {
        removedSessionId: result.sessionId,
      } satisfies SidebarChangedNotification)
      return { result }
    },
  },
  handlerEntry<ApiRevertSessionResponse>(
    "session/revert",
    sessionScope,
    (handlers, params) => handlers.revertSession(params),
    true,
  ),
  handlerEntry<ApiCompactSessionResponse>(
    "session/compact",
    sessionScope,
    (handlers, params) => handlers.compactSession(params),
  ),
  handlerEntry<ApiResumeTurnResponse>(
    "session/turn/resume",
    sessionScope,
    (handlers, params) => handlers.resumeTurn(params),
  ),
  handlerEntry<ApiAdmitInputResponse | ApiSteerInputResponse>(
    "session/input",
    sessionScope,
    (handlers, params) => handlers.admitInput(params),
  ),
  handlerEntry<SessionExecResponse>(
    "session/exec",
    sessionScope,
    (handlers, params) => {
      if (handlers.execSession === undefined) {
        return Promise.resolve({
          ok: false,
          status: 501,
          error: {
            code: ApiErrorCode.InternalError,
            message: "session/exec is not available on this server.",
          },
        })
      }
      return handlers.execSession(params)
    },
  ),
  handlerEntry<ApiAdmitInputResponse>(
    "session/input/queue",
    sessionScope,
    (handlers, params) => handlers.queueInput(params),
  ),
  handlerEntry<{ items: readonly QueuedInput[] }>(
    "session/queue/list",
    sessionSharedReadScope,
    (handlers, params) => handlers.listQueuedInputs(params),
  ),
  handlerEntry<{ item: QueuedInput }>(
    "session/queue/update",
    sessionScope,
    (handlers, params) => handlers.updateQueuedInput(params),
  ),
  handlerEntry<{ items: readonly QueuedInput[] }>(
    "session/queue/reorder",
    sessionScope,
    (handlers, params) => handlers.reorderQueuedInputs(params),
  ),
  handlerEntry<ApiAdmitInputResponse>(
    "session/queue/start",
    sessionScope,
    (handlers, params) => handlers.startQueuedInput(params),
  ),
  handlerEntry<ApiSteerInputResponse>(
    "session/input/steer",
    sessionScope,
    (handlers, params) => handlers.steerInput(params),
  ),
  handlerEntry<ApiCancelInputResponse>(
    "session/input/cancel",
    sessionScope,
    (handlers, params) => handlers.cancelInput(params),
  ),
  {
    ...handlerEntry<ApiCancelTurnResponse>(
      "session/turn/cancel",
      sessionScope,
      (handlers, params) => handlers.cancelTurn(params),
    ),
    shutdownContinuation: true,
  },
  {
    method: "session/open",
    shutdownContinuation: true,
    scope: sessionSharedReadScope,
    async invoke(params, context) {
      const { sessionId } = parseSessionOpenParams(params)
      const outcome = await context.subscriptions.open({
        sessionId,
        connectionId: context.connectionId,
      })
      if (!outcome.ok) return { result: adaptHandlerResult(outcome.result) }
      return {
        result: outcome.response,
        afterResponse: outcome.startLiveDelivery,
      }
    },
  },
  {
    method: "session/unsubscribe",
    shutdownContinuation: true,
    scope: sessionScope,
    async invoke(params, context) {
      const request = parseSessionUnsubscribeParams(params)
      context.subscriptions.unsubscribe(context.connectionId, request.sessionId)
      return { result: {} }
    },
  },
  {
    method: "project/list",
    scope: () => ({ kind: "globalSharedRead", name: "projects" }),
    async invoke(params, context) {
      const store = requireProjectStore(context, "project/list")
      const request = parseProjectListParams(params)
      try {
        const page = await store.listProjects(request)
        return {
          result: {
            projects: page.projects,
            ...(page.nextCursor === undefined
              ? {}
              : { nextCursor: page.nextCursor }),
          } satisfies ApiListProjectsResponse,
        }
      } catch (error) {
        mapProjectStoreError(error)
      }
    },
  },
  {
    method: "project/open",
    scope: () => ({ kind: "global", name: "projects" }),
    async invoke(params, context) {
      const store = requireProjectStore(context, "project/open")
      const request = requireParamsRecord(params, "project/open")
      if (typeof request.path !== "string" || !isAbsolute(request.path))
        throw invalidParams("Choose a project folder using an absolute path.")
      if (
        request.name !== undefined &&
        (typeof request.name !== "string" || !request.name.trim())
      )
        throw invalidParams("Enter a project name.")
      let folder: string
      try {
        folder = await realpath(request.path)
        if (!(await stat(folder)).isDirectory())
          throw invalidParams("Choose a folder, not a file.")
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === "ENOENT" || code === "ENOTDIR")
          throw invalidParams(
            "This folder does not exist. Check the path and try again.",
          )
        if (code === "EACCES" || code === "EPERM")
          throw invalidParams(
            "This folder cannot be accessed. Check its permissions.",
          )
        throw error
      }
      // Opening a folder reuses its saved project, including a symbolic link
      // to an existing root. The projects queue serializes concurrent opens.
      let cursor: string | undefined
      do {
        const page = await store.listProjects(cursor ? { cursor } : {})
        for (const project of page.projects) {
          for (const root of project.roots) {
            let existing = normalize(root)
            try {
              existing = await realpath(root)
            } catch (error) {
              if (
                !["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(
                  (error as NodeJS.ErrnoException).code ?? "",
                )
              )
                throw error
            }
            if (existing === folder)
              return { result: { project } satisfies ApiCreateProjectResponse }
          }
        }
        cursor = page.nextCursor
      } while (cursor)
      const created = await store.createProject({
        name:
          typeof request.name === "string"
            ? request.name.trim()
            : basename(folder) || folder,
        roots: [folder],
      })
      return {
        result: { project: created.project } satisfies ApiCreateProjectResponse,
        afterResponse: notifyProjectChanged(
          context,
          created.project.id,
          "created",
        ),
      }
    },
  },
  {
    method: "project/create",
    scope: () => ({ kind: "global", name: "projects" }),
    async invoke(params, context) {
      const store = requireProjectStore(context, "project/create")
      const request = parseProjectCreateParams(params)
      try {
        const created = await createProject(store, request)
        return {
          result: {
            project: created.project,
          } satisfies ApiCreateProjectResponse,
          ...(created.created
            ? {
                afterResponse: notifyProjectChanged(
                  context,
                  created.project.id,
                  "created",
                ),
              }
            : {}),
        }
      } catch (error) {
        mapProjectStoreError(error)
      }
    },
  },
  {
    method: "project/update",
    scope: () => ({ kind: "global", name: "projects" }),
    async invoke(params, context) {
      const store = requireProjectStore(context, "project/update")
      const request = parseProjectUpdateParams(params)
      const roots =
        request.roots === undefined
          ? undefined
          : await canonicalizeProjectRoots(request.roots)
      try {
        const updated = await store.updateProject(request.projectId, {
          ...(request.name === undefined ? {} : { name: request.name }),
          ...(roots === undefined ? {} : { roots }),
          ...(request.metadata === undefined
            ? {}
            : { metadata: request.metadata }),
          ...(request.pinned === undefined ? {} : { pinned: request.pinned }),
        })
        if (updated === undefined) throw projectNotFound(request.projectId)
        return {
          result: {
            project: updated.project,
          } satisfies ApiUpdateProjectResponse,
          // No-op updates suppress the notification, Codex-style.
          ...(updated.changed
            ? {
                afterResponse: notifyProjectChanged(
                  context,
                  request.projectId,
                  "updated",
                ),
              }
            : {}),
        }
      } catch (error) {
        mapProjectStoreError(error)
      }
    },
  },
  {
    method: "project/move",
    scope: () => ({ kind: "global", name: "projects" }),
    async invoke(params, context) {
      const store = requireProjectStore(context, "project/move")
      const request = parseProjectMoveParams(params)
      try {
        const outcome = await store.moveProject(
          request.projectId,
          request.toPosition,
        )
        if (outcome === undefined) throw projectNotFound(request.projectId)
        return {
          result: {},
          ...(outcome === ProjectMoveOutcome.Moved
            ? {
                afterResponse: notifyProjectChanged(
                  context,
                  request.projectId,
                  "updated",
                ),
              }
            : {}),
        }
      } catch (error) {
        mapProjectStoreError(error)
      }
    },
  },
  {
    method: "project/delete",
    scope: () => ({ kind: "global", name: "projects" }),
    async invoke(params, context) {
      const store = requireProjectStore(context, "project/delete")
      const request = parseProjectIdParams(params, "project/delete")
      try {
        if (!(await store.deleteProject(request.projectId))) {
          throw projectNotFound(request.projectId)
        }
        return {
          result: {},
          afterResponse: notifyProjectChanged(
            context,
            request.projectId,
            "deleted",
          ),
        }
      } catch (error) {
        mapProjectStoreError(error)
      }
    },
  },
  {
    method: "provider/list",
    // The response embeds the user preference read from the config store, so
    // it shares the config queue key with userPreference/write (Codex keys
    // config reads and writes on one name).
    scope: () => ({ kind: "globalSharedRead", name: "config" }),
    async invoke(_params, context) {
      if (context.providers === undefined) throw unavailable("provider/list")
      return { result: await context.providers() }
    },
  },
  {
    method: "model/preview",
    scope: () => ({ kind: "globalSharedRead", name: "config" }),
    async invoke(params, context) {
      if (context.previewModel === undefined) throw unavailable("model/preview")
      const record = requireParamsRecord(params, "model/preview")
      if (
        record.sessionId !== undefined &&
        (typeof record.sessionId !== "string" || !record.sessionId.trim())
      )
        throw invalidParams("sessionId must be a non-empty string.")
      const selection = requireParamsRecord(record.selection, "selection")
      if (
        typeof selection.provider !== "string" ||
        !selection.provider.trim() ||
        typeof selection.model !== "string" ||
        !selection.model.trim()
      )
        throw invalidParams("selection must name a provider and model.")
      for (const field of ["effort", "speed"] as const)
        if (
          selection[field] !== undefined &&
          (typeof selection[field] !== "string" || !selection[field].trim())
        )
          throw invalidParams(`${field} must be a non-empty string.`)
      const requirements =
        record.requirements === undefined
          ? {}
          : requireParamsRecord(record.requirements, "requirements")
      if (
        requirements.inputModalities !== undefined &&
        (!Array.isArray(requirements.inputModalities) ||
          requirements.inputModalities.some(
            (value) => !["text", "image", "video"].includes(value),
          ))
      )
        throw invalidParams(
          "inputModalities must contain text, image or video.",
        )
      if (
        requirements.contextWindowTokens !== undefined &&
        (typeof requirements.contextWindowTokens !== "number" ||
          !Number.isSafeInteger(requirements.contextWindowTokens) ||
          requirements.contextWindowTokens <= 0)
      )
        throw invalidParams("contextWindowTokens must be a positive integer.")
      return {
        result: await context.previewModel({
          ...(typeof record.sessionId === "string"
            ? { sessionId: record.sessionId }
            : {}),
          selection: {
            provider: selection.provider,
            model: selection.model,
            ...(typeof selection.effort === "string"
              ? { effort: selection.effort }
              : {}),
            ...(typeof selection.speed === "string"
              ? { speed: selection.speed }
              : {}),
          },
          requirements: {
            ...(Array.isArray(requirements.inputModalities)
              ? {
                  inputModalities: requirements.inputModalities as (
                    | "text"
                    | "image"
                    | "video"
                  )[],
                }
              : {}),
            ...(typeof requirements.contextWindowTokens === "number"
              ? { contextWindowTokens: requirements.contextWindowTokens }
              : {}),
          },
        }),
      }
    },
  },
  {
    method: "subscription/read",
    scope: () => undefined,
    async invoke(params, context) {
      if (context.subscriptionUsage === undefined)
        throw unavailable("subscription/read")
      const record = requireParamsRecord(params, "subscription/read")
      if (typeof record.provider !== "string" || !record.provider.trim())
        throw invalidParams("provider must name a configured account.")
      if (record.refresh !== undefined && typeof record.refresh !== "boolean")
        throw invalidParams("refresh must be a boolean.")
      return {
        result: await context.subscriptionUsage(
          record.provider,
          record.refresh,
        ),
      }
    },
  },
  {
    method: "config/read",
    scope: () => ({ kind: "globalSharedRead", name: "config" }),
    async invoke(params, context) {
      if (context.userConfig === undefined) throw unavailable("config/read")
      const record = requireParamsRecord(params ?? {}, "config/read")
      if (record.cwd !== undefined && typeof record.cwd !== "string") {
        throw invalidParams("cwd must be a string when provided.")
      }
      return {
        result: await context.userConfig.readSnapshot({
          ...(record.cwd === undefined ? {} : { cwd: record.cwd }),
          ...(record.includeMcp === true ? { includeMcp: true } : {}),
        }),
      }
    },
  },
  {
    method: "config/readFile",
    scope: () => ({ kind: "globalSharedRead", name: "config" }),
    async invoke(params, context) {
      if (!context.userConfig) throw unavailable("config/readFile")
      const { cwd } = requireParamsRecord(params, "config/readFile")
      if (cwd !== undefined && (typeof cwd !== "string" || !cwd))
        throw invalidParams("cwd must be a non-empty string when provided.")
      return { result: await context.userConfig.readFile(cwd) }
    },
  },
  {
    method: "config/writeFile",
    scope: () => ({ kind: "global", name: "config" }),
    async invoke(params, context) {
      if (!context.userConfig) throw unavailable("config/writeFile")
      const record = requireParamsRecord(params, "config/writeFile")
      const { content, expectedVersion } = record
      if (typeof content !== "string" || typeof expectedVersion !== "string")
        throw invalidParams("File edits require content and a version.")
      const project =
        record.cwd !== undefined ||
        record.projectId !== undefined ||
        record.expectedUserVersion !== undefined
          ? await configProjectWrite(context, "config/writeFile", record)
          : undefined
      const snapshot = await context.userConfig.writeFile({
        content,
        expectedVersion,
        ...project,
      })
      const layer = snapshot.layers.find(
        (item) => item.source === (project ? "project" : "user"),
      )
      if (!layer) throw new Error("Missing saved configuration layer.")
      if (!project) await context.providerConfiguration?.reload()
      return { result: { version: layer.version } }
    },
  },
  {
    method: "config/write",
    scope: () => ({ kind: "global", name: "config" }),
    async invoke(params, context) {
      if (context.userConfig === undefined) throw unavailable("config/write")
      const record = requireParamsRecord(params, "config/write")
      if (
        !Array.isArray(record.keyPath) ||
        record.keyPath.length === 0 ||
        !record.keyPath.every(
          (segment) =>
            typeof segment === "string" &&
            segment.trim() !== "" &&
            segment !== "__proto__" &&
            segment !== "constructor" &&
            segment !== "prototype",
        )
      ) {
        throw invalidParams("keyPath contains an invalid segment.")
      }
      if (
        record.expectedVersion !== undefined &&
        typeof record.expectedVersion !== "string"
      ) {
        throw invalidParams("expectedVersion must be a string when provided.")
      }
      if (record.cwd !== undefined && typeof record.cwd !== "string") {
        throw invalidParams("cwd must be a string when provided.")
      }
      const project =
        record.projectId !== undefined ||
        record.expectedUserVersion !== undefined
          ? await configProjectWrite(context, "config/write", record)
          : undefined
      if (record.remove !== undefined && typeof record.remove !== "boolean")
        throw invalidParams("remove must be a boolean.")
      const result = await context.userConfig.writeValue({
        keyPath: record.keyPath as string[],
        value: record.value,
        ...project,
        ...(record.remove ? { remove: true } : {}),
        ...(record.expectedVersion === undefined
          ? {}
          : { expectedVersion: record.expectedVersion }),
        ...(record.cwd === undefined ? {} : { cwd: record.cwd }),
      })
      if (record.keyPath[0] === "model_providers")
        await context.providerConfiguration?.reload()
      return { result }
    },
  },
  {
    method: "clientState/read",
    scope: () => ({ kind: "globalSharedRead", name: "client-state" }),
    async invoke(params, context) {
      if (context.clientState === undefined)
        throw unavailable("clientState/read")
      requireParamsRecord(params ?? {}, "clientState/read")
      return {
        result: {
          entries: context.clientState.read(),
        },
      }
    },
  },
  {
    method: "clientState/write",
    scope: () => ({ kind: "global", name: "client-state" }),
    async invoke(params, context) {
      if (context.clientState === undefined)
        throw unavailable("clientState/write")
      const record = requireParamsRecord(params, "clientState/write")
      const entries = parseClientStateEntries(record.entries)
      const monotonicMax = parseClientStateMonotonic(record.monotonicMax)
      const writeInput: ClientStateWriteParams = {
        ...(entries === undefined ? {} : { entries }),
        ...(monotonicMax === undefined ? {} : { monotonicMax }),
      }
      if (
        Object.keys(entries ?? {}).length +
          Object.keys(monotonicMax ?? {}).length >
        CLIENT_STATE_MAX_BATCH_SIZE
      ) {
        throw invalidParams("clientState/write batch exceeds maximum size.")
      }
      const { entries: next, changed } = context.clientState.write(writeInput)
      if (Object.keys(changed).length > 0) {
        context.broadcastNotification(clientStateChangedMethod, { changed })
      }
      return {
        result: { entries: next },
      }
    },
  },
  {
    method: "userPreference/write",
    scope: () => ({ kind: "global", name: "config" }),
    async invoke(params, context) {
      if (context.userConfig === undefined) {
        throw unavailable("userPreference/write")
      }
      const preference = requireUserModelPreference(
        params,
        context.availableProviders ?? [],
      )
      if (!preference.ok)
        return { result: adaptHandlerResult(preference.result) }
      const userPreference = await context.userConfig.write(preference.value)
      return {
        result: {
          userPreference,
        } satisfies ApiUpdateUserModelPreferenceResponse,
      }
    },
  },
]

function isValidClientStateKey(key: string): boolean {
  return (
    key.length > 0 &&
    key.length <= CLIENT_STATE_MAX_KEY_LENGTH &&
    key !== "__proto__" &&
    key !== "constructor" &&
    key !== "prototype"
  )
}

function parseClientStateEntries(
  value: unknown,
): Record<string, string | null> | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidParams("entries must be an object.")
  }
  const parsed: Record<string, string | null> = Object.create(null)
  for (const [key, entry] of Object.entries(value)) {
    if (!isValidClientStateKey(key)) {
      throw invalidParams("entries contains an invalid key.")
    }
    if (
      entry !== null &&
      (typeof entry !== "string" ||
        entry.length > CLIENT_STATE_MAX_VALUE_LENGTH)
    ) {
      throw invalidParams(`entries.${key} must be a string or null.`)
    }
    parsed[key] = entry
  }
  return parsed
}

function parseClientStateMonotonic(
  value: unknown,
): Record<string, number> | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidParams("monotonicMax must be an object.")
  }
  const parsed: Record<string, number> = Object.create(null)
  for (const [key, entry] of Object.entries(value)) {
    if (!isValidClientStateKey(key)) {
      throw invalidParams("monotonicMax contains an invalid key.")
    }
    if (
      typeof entry !== "number" ||
      !Number.isSafeInteger(entry) ||
      entry <= 0
    ) {
      throw invalidParams(
        `monotonicMax.${key} must be a positive safe integer.`,
      )
    }
    parsed[key] = entry
  }
  return parsed
}
