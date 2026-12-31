export type {
  MemoryRpcParams,
  MemoryRpcResponses,
} from "../../protocol/rpc-memory.ts"

import {
  MemoryStoreConflictError,
  MemoryStoreNotFoundError,
  MemoryStoreValidationError,
} from "../../core/memory-files.ts"
import {
  type MemoryForgetReason,
  type MemoryKind,
  type MemoryScope,
  type MemoryStatus,
  memoryForgetReasons,
  memoryKinds,
  memoryScopes,
  memoryStatuses,
  type ThreadMemoryMode,
  threadMemoryModes,
} from "../../protocol/memory.ts"
import type {
  MemoryArchiveParams,
  MemoryCreateParams,
  MemoryForgetParams,
  MemoryImportParams,
  MemoryListParams,
  MemorySessionModeGetParams,
  MemorySessionModeSetParams,
  MemorySyncParams,
  MemoryUpdateParams,
} from "../../protocol/rpc-memory.ts"
import type { MemoryService } from "../memory-service.ts"
import { listCodexMemoryFiles } from "../codex-memory-files.ts"
import { memoryTransferLimit } from "../../shared/memory-transfer.ts"
import { ApiErrorCode } from "../protocol.ts"
import { INTERNAL_ERROR, INVALID_PARAMS, METHOD_NOT_FOUND } from "./messages.ts"
import {
  invalidParams,
  type RpcMethodContext,
  type RpcMethodDefinition,
  RpcMethodError,
  requireParamsRecord,
} from "./method-types.ts"

const CONFLICT_RPC_CODE = -32009

function requireMemoryService(
  context: RpcMethodContext,
  method: string,
): MemoryService {
  if (context.memory === undefined) {
    throw new RpcMethodError(
      METHOD_NOT_FOUND,
      `${method} is not available on this server.`,
      { code: ApiErrorCode.NotFound },
    )
  }
  return context.memory
}

async function runMemoryService<T>(work: () => Promise<T> | T): Promise<T> {
  try {
    return await work()
  } catch (error) {
    if (error instanceof MemoryStoreValidationError) {
      throw new RpcMethodError(INVALID_PARAMS, error.message, {
        code: ApiErrorCode.InvalidInput,
      })
    }
    if (error instanceof MemoryStoreConflictError) {
      throw new RpcMethodError(CONFLICT_RPC_CODE, error.message, {
        code: ApiErrorCode.Conflict,
        ...(error.expected === undefined ? {} : { expected: error.expected }),
        ...(error.actual === undefined ? {} : { actual: error.actual }),
      })
    }
    if (error instanceof MemoryStoreNotFoundError) {
      throw new RpcMethodError(INTERNAL_ERROR, error.message, {
        code: ApiErrorCode.NotFound,
      })
    }
    throw error
  }
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "string") {
    throw invalidParams(`${field} must be a string.`)
  }
  return value
}

function requiredNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw invalidParams(`${field} must be a non-empty string.`)
  }
  return value
}

function optionalExpectedRevision(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw invalidParams("expectedRevision must be a positive integer.")
  }
  return value
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "boolean") {
    throw invalidParams(`${field} must be a boolean.`)
  }
  return value
}

function parseMemoryScope(value: unknown, field = "scope"): MemoryScope {
  if (
    typeof value !== "string" ||
    !(memoryScopes as readonly string[]).includes(value)
  ) {
    throw invalidParams(`${field} must be one of: ${memoryScopes.join(", ")}.`)
  }
  return value as MemoryScope
}

function parseMemoryKind(value: unknown, field = "kind"): MemoryKind {
  if (
    typeof value !== "string" ||
    !(memoryKinds as readonly string[]).includes(value)
  ) {
    throw invalidParams(`${field} must be one of: ${memoryKinds.join(", ")}.`)
  }
  return value as MemoryKind
}

function parseMemoryStatus(value: unknown, field = "status"): MemoryStatus {
  if (
    typeof value !== "string" ||
    !(memoryStatuses as readonly string[]).includes(value)
  ) {
    throw invalidParams(
      `${field} must be one of: ${memoryStatuses.join(", ")}.`,
    )
  }
  return value as MemoryStatus
}

function parseForgetReason(value: unknown): MemoryForgetReason {
  if (
    typeof value !== "string" ||
    !(memoryForgetReasons as readonly string[]).includes(value)
  ) {
    throw invalidParams(
      `reason must be one of: ${memoryForgetReasons.join(", ")}.`,
    )
  }
  return value as MemoryForgetReason
}

function parseThreadMemoryMode(value: unknown): ThreadMemoryMode {
  if (
    typeof value !== "string" ||
    !(threadMemoryModes as readonly string[]).includes(value)
  ) {
    throw invalidParams(`mode must be one of: ${threadMemoryModes.join(", ")}.`)
  }
  return value as ThreadMemoryMode
}

function parseListParams(params: unknown): MemoryListParams {
  const record = requireParamsRecord(params ?? {}, "memory/list")
  const rawScope = record.scope
  let scope: "all" | MemoryScope | undefined
  if (rawScope !== undefined) {
    if (rawScope === "all") {
      scope = "all"
    } else {
      scope = parseMemoryScope(rawScope)
    }
  }
  const status =
    record.status === undefined ? undefined : parseMemoryStatus(record.status)
  const cwd = optionalString(record.cwd, "cwd")
  const projectId = optionalString(record.projectId, "projectId")
  const query = optionalString(record.query, "query")
  const limit = record.limit
  if (
    limit !== undefined &&
    (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 0)
  ) {
    throw invalidParams("limit must be a non-negative integer.")
  }
  const includeTombstones = optionalBoolean(
    record.includeTombstones,
    "includeTombstones",
  )
  return {
    ...(scope === undefined ? {} : { scope }),
    ...(status === undefined ? {} : { status }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(projectId === undefined ? {} : { projectId }),
    ...(query === undefined ? {} : { query }),
    ...(limit === undefined ? {} : { limit }),
    ...(includeTombstones === undefined ? {} : { includeTombstones }),
  }
}

function parseCreateParams(params: unknown): MemoryCreateParams {
  const record = requireParamsRecord(params, "memory/create")
  const scope = parseMemoryScope(record.scope)
  const kind = parseMemoryKind(record.kind)
  const title = requiredNonEmptyString(record.title, "title")
  if (typeof record.body !== "string") {
    throw invalidParams("body must be a string.")
  }
  const cwd = optionalString(record.cwd, "cwd")
  const projectId = optionalString(record.projectId, "projectId")
  const pinned = optionalBoolean(record.pinned, "pinned")
  return {
    scope,
    kind,
    title,
    body: record.body,
    ...(cwd === undefined ? {} : { cwd }),
    ...(projectId === undefined ? {} : { projectId }),
    ...(pinned === undefined ? {} : { pinned }),
  }
}

function parseUpdateParams(params: unknown): MemoryUpdateParams {
  const record = requireParamsRecord(params, "memory/update")
  const id = requiredNonEmptyString(record.id, "id")
  const expectedRevision = optionalExpectedRevision(record.expectedRevision)
  const cwd = optionalString(record.cwd, "cwd")
  const projectId = optionalString(record.projectId, "projectId")
  const title =
    record.title === undefined
      ? undefined
      : requiredNonEmptyString(record.title, "title")
  const body = optionalString(record.body, "body")
  const kind =
    record.kind === undefined ? undefined : parseMemoryKind(record.kind)
  const pinned = optionalBoolean(record.pinned, "pinned")
  const status =
    record.status === undefined ? undefined : parseMemoryStatus(record.status)
  if (
    title === undefined &&
    body === undefined &&
    kind === undefined &&
    pinned === undefined &&
    status === undefined
  ) {
    throw invalidParams(
      "memory/update requires at least one field to update (title, body, kind, pinned, or status).",
    )
  }
  return {
    id,
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(projectId === undefined ? {} : { projectId }),
    ...(title === undefined ? {} : { title }),
    ...(body === undefined ? {} : { body }),
    ...(kind === undefined ? {} : { kind }),
    ...(pinned === undefined ? {} : { pinned }),
    ...(status === undefined ? {} : { status }),
  }
}

function parseArchiveParams(
  params: unknown,
  method: string,
): MemoryArchiveParams {
  const record = requireParamsRecord(params, method)
  const id = requiredNonEmptyString(record.id, "id")
  const expectedRevision = optionalExpectedRevision(record.expectedRevision)
  const cwd = optionalString(record.cwd, "cwd")
  const projectId = optionalString(record.projectId, "projectId")
  return {
    id,
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(projectId === undefined ? {} : { projectId }),
  }
}

function parseForgetParams(params: unknown): MemoryForgetParams {
  const record = requireParamsRecord(params, "memory/forget")
  const id = requiredNonEmptyString(record.id, "id")
  const expectedRevision = optionalExpectedRevision(record.expectedRevision)
  const reason =
    record.reason === undefined ? undefined : parseForgetReason(record.reason)
  const cwd = optionalString(record.cwd, "cwd")
  const projectId = optionalString(record.projectId, "projectId")
  return {
    id,
    ...(expectedRevision === undefined ? {} : { expectedRevision }),
    ...(reason === undefined ? {} : { reason }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(projectId === undefined ? {} : { projectId }),
  }
}

function parseSyncParams(params: unknown): MemorySyncParams {
  const record = requireParamsRecord(params ?? {}, "memory/sync")
  const cwd = optionalString(record.cwd, "cwd")
  const projectId = optionalString(record.projectId, "projectId")
  return {
    ...(cwd === undefined ? {} : { cwd }),
    ...(projectId === undefined ? {} : { projectId }),
  }
}

function parseSessionModeGetParams(
  params: unknown,
): MemorySessionModeGetParams {
  const record = requireParamsRecord(params, "memory/sessionMode/get")
  const threadId = requiredNonEmptyString(record.threadId, "threadId")
  return { threadId }
}

function parseSessionModeSetParams(
  params: unknown,
): MemorySessionModeSetParams {
  const record = requireParamsRecord(params, "memory/sessionMode/set")
  const threadId = requiredNonEmptyString(record.threadId, "threadId")
  const mode = parseThreadMemoryMode(record.mode)
  return { threadId, mode }
}

function parseCodexLayout(value: unknown) {
  if (value !== "memories" && value !== "memories_v2")
    throw invalidParams("Choose a Codex memory directory.")
  return value
}

function parseImportParams(
  record: Record<string, unknown>,
): MemoryImportParams {
  const { platform } = record
  if (platform === "codex") {
    return {
      ...parseSyncParams(record),
      scope: parseMemoryScope(record.scope),
      platform,
      layout: parseCodexLayout(record.layout),
      file: requiredNonEmptyString(record.file, "file"),
    }
  }
  if (
    platform !== "chatgpt" &&
    platform !== "gemini" &&
    platform !== "yakitori"
  ) {
    throw invalidParams("Unsupported memory source.")
  }
  return {
    ...parseSyncParams(record),
    scope: parseMemoryScope(record.scope),
    platform,
    text: requiredNonEmptyString(record.text, "text"),
  }
}

export const memoryMethods: readonly RpcMethodDefinition[] = [
  {
    method: "memory/codex/list",
    scope: () => ({ kind: "globalSharedRead", name: "memory" }),
    async invoke(_params, context) {
      requireMemoryService(context, "memory/codex/list")
      return {
        result: { directories: await runMemoryService(listCodexMemoryFiles) },
      }
    },
  },
  {
    method: "memory/codex/export",
    scope: () => ({ kind: "global", name: "memory" }),
    async invoke(params, context) {
      const service = requireMemoryService(context, "memory/codex/export")
      const record = requireParamsRecord(params, "memory/codex/export")
      if (
        !Array.isArray(record.selected) ||
        !record.selected.length ||
        record.selected.length > memoryTransferLimit
      )
        throw invalidParams("Select a batch of memories to export.")
      const selected = record.selected.map((item: unknown) => {
        const row = requireParamsRecord(item, "selected")
        const revision = optionalExpectedRevision(row.revision)
        if (revision === undefined)
          throw invalidParams("Missing memory revision.")
        return { id: requiredNonEmptyString(row.id, "id"), revision }
      })
      return {
        result: await runMemoryService(() =>
          service.exportToCodex({
            ...parseSyncParams(record),
            layout: parseCodexLayout(record.layout),
            root: requiredNonEmptyString(record.root, "root"),
            scope: parseMemoryScope(record.scope),
            selected,
          }),
        ),
      }
    },
  },
  {
    method: "memory/import/preview",
    scope: () => ({ kind: "globalSharedRead", name: "memory" }),
    async invoke(params, context) {
      const memory = requireMemoryService(context, "memory/import/preview")
      const parsed = parseImportParams(
        requireParamsRecord(params, "memory/import/preview"),
      )
      return {
        result: await runMemoryService(() => memory.previewImport(parsed)),
      }
    },
  },
  {
    method: "memory/import/commit",
    scope: () => ({ kind: "global", name: "memory" }),
    async invoke(params, context) {
      const memory = requireMemoryService(context, "memory/import/commit")
      const record = requireParamsRecord(params, "memory/import/commit")
      const { selected } = record
      if (
        !Array.isArray(selected) ||
        !selected.length ||
        !selected.every((key) => typeof key === "string")
      )
        throw invalidParams("Select memories to import.")
      const parsed = parseImportParams(record)
      return {
        result: await runMemoryService(() =>
          memory.commitImport({ ...parsed, selected }),
        ),
      }
    },
  },
  {
    method: "memory/import/undo",
    scope: () => ({ kind: "global", name: "memory" }),
    async invoke(params, context) {
      const memory = requireMemoryService(context, "memory/import/undo")
      const record = requireParamsRecord(params, "memory/import/undo")
      const revisionId = requiredNonEmptyString(record.revisionId, "revisionId")
      return {
        result: await runMemoryService(() => memory.undoImport(revisionId)),
      }
    },
  },
  {
    method: "memory/list",
    scope: () => ({ kind: "globalSharedRead", name: "memory" }),
    async invoke(params, context) {
      const memory = requireMemoryService(context, "memory/list")
      const parsed = parseListParams(params)
      return {
        result: await runMemoryService(() => memory.list(parsed)),
      }
    },
  },
  {
    method: "memory/create",
    scope: () => ({ kind: "global", name: "memory" }),
    async invoke(params, context) {
      const memory = requireMemoryService(context, "memory/create")
      const parsed = parseCreateParams(params)
      return {
        result: await runMemoryService(() => memory.create(parsed)),
      }
    },
  },
  {
    method: "memory/update",
    scope: () => ({ kind: "global", name: "memory" }),
    async invoke(params, context) {
      const memory = requireMemoryService(context, "memory/update")
      const parsed = parseUpdateParams(params)
      return {
        result: await runMemoryService(() => memory.update(parsed)),
      }
    },
  },
  {
    method: "memory/archive",
    scope: () => ({ kind: "global", name: "memory" }),
    async invoke(params, context) {
      const memory = requireMemoryService(context, "memory/archive")
      const parsed = parseArchiveParams(params, "memory/archive")
      return {
        result: await runMemoryService(() => memory.archive(parsed)),
      }
    },
  },
  {
    method: "memory/restore",
    scope: () => ({ kind: "global", name: "memory" }),
    async invoke(params, context) {
      const memory = requireMemoryService(context, "memory/restore")
      const parsed = parseArchiveParams(params, "memory/restore")
      return {
        result: await runMemoryService(() => memory.restore(parsed)),
      }
    },
  },
  {
    method: "memory/forget",
    scope: () => ({ kind: "global", name: "memory" }),
    async invoke(params, context) {
      const memory = requireMemoryService(context, "memory/forget")
      const parsed = parseForgetParams(params)
      return {
        result: await runMemoryService(() => memory.forget(parsed)),
      }
    },
  },
  {
    method: "memory/sync",
    scope: () => ({ kind: "global", name: "memory" }),
    async invoke(params, context) {
      const memory = requireMemoryService(context, "memory/sync")
      const parsed = parseSyncParams(params)
      return {
        result: await runMemoryService(() => memory.sync(parsed)),
      }
    },
  },
  {
    method: "memory/sessionMode/get",
    scope: () => ({ kind: "globalSharedRead", name: "memory" }),
    async invoke(params, context) {
      const memory = requireMemoryService(context, "memory/sessionMode/get")
      const parsed = parseSessionModeGetParams(params)
      return {
        result: await runMemoryService(() => memory.getSessionMode(parsed)),
      }
    },
  },
  {
    method: "memory/sessionMode/set",
    scope: () => ({ kind: "global", name: "memory" }),
    async invoke(params, context) {
      const memory = requireMemoryService(context, "memory/sessionMode/set")
      const parsed = parseSessionModeSetParams(params)
      return {
        result: await runMemoryService(() => memory.setSessionMode(parsed)),
      }
    },
  },
]
