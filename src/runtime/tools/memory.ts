import type { JsonObject, JsonValue } from "../../kernel/index.ts"
import {
  memoryForgetReasons,
  memoryKinds,
  memoryScopes,
  type MemoryForgetReason,
  type MemoryKind,
  type MemoryScope,
} from "../../protocol/memory.ts"
import {
  isMemoryVerificationRequired,
  MemoryRuntimeError,
  type MemoryRuntimePort,
} from "../extensions/memory.ts"
import { noToolApprovalRequired } from "./approval-requirements.ts"
import { plainToolName } from "./tool-name.ts"
import type {
  RuntimeTool,
  ToolExecutionContext,
  ToolExecutionResult,
} from "./types.ts"

export const MEMORY_READ_TOOL_NAMES = ["memory_search", "memory_read"] as const
export const MEMORY_WRITE_TOOL_NAMES = [
  "memory_remember",
  "memory_forget",
] as const
export const MEMORY_TOOL_NAMES = [
  ...MEMORY_READ_TOOL_NAMES,
  ...MEMORY_WRITE_TOOL_NAMES,
] as const

const DEFAULT_SEARCH_LIMIT = 10
const MAX_SEARCH_LIMIT = 50
const DEFAULT_REMEMBER_SCOPE = "project"
const MAX_TITLE_CHARACTERS = 256
const MAX_BODY_CHARACTERS = 65_536
const MAX_IDENTIFIER_CHARACTERS = 1_024

export function createMemoryTools(): readonly RuntimeTool[] {
  return [
    createMemorySearchTool(),
    createMemoryReadTool(),
    createMemoryRememberTool(),
    createMemoryForgetTool(),
  ]
}

function createMemorySearchTool(): RuntimeTool {
  return {
    toolName: plainToolName("memory_search"),
    exposure: "direct",
    effect: "observe",
    supportsParallelToolCalls: true,
    approvalRequirement: noToolApprovalRequired,
    description:
      "Search the active Mate's memory entries by keyword or phrase. Returns matching titles, summaries, scopes, kinds, and paths for follow-up with memory_read.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: {
          type: "string",
          minLength: 1,
          description: "Keywords or phrase to search in Mate memory.",
        },
        scope: {
          type: "string",
          enum: ["all", ...memoryScopes],
          default: "all",
          description:
            "Optional scope filter: global, project, or all (default).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_SEARCH_LIMIT,
          default: DEFAULT_SEARCH_LIMIT,
          description: "Maximum number of matching memory entries to return.",
        },
      },
      required: ["query"],
    },
    async execute(input, context) {
      const memory = await requireReadableMemory(context)
      if (!memory.ok) return memory.error
      const parsed = parseSearchInput(input)
      if (!parsed.ok) return failure("invalid_tool_input", parsed.message)
      return runMemoryCall(async () => {
        const hits = await memory.port.search(parsed.value)
        const output: JsonObject = {
          hits: hits.map((hit) => ({
            id: hit.id,
            scope: hit.scope,
            kind: hit.kind,
            title: hit.title,
            summary: hit.summary,
            relativePath: hit.relativePath,
            origin: hit.origin,
            userModified: hit.userModified,
            pinned: hit.pinned,
            updatedAt: new Date(hit.updatedAtMs).toISOString(),
            updatedAtMs: hit.updatedAtMs,
          })),
        }
        return success(output, JSON.stringify(output))
      })
    },
  }
}

function createMemoryReadTool(): RuntimeTool {
  return {
    toolName: plainToolName("memory_read"),
    exposure: "direct",
    effect: "observe",
    supportsParallelToolCalls: true,
    approvalRequirement: noToolApprovalRequired,
    description:
      "Read a full Mate memory entry by ID or relative path. Returns metadata (updatedAt, ageDays, origin, userModified, verificationRequired) alongside the body. Verify referenced workspace facts before relying on stale entries.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        id_or_path: {
          type: "string",
          minLength: 1,
          description:
            "Memory entry ID or relative path from the memory index or memory_search.",
        },
      },
      required: ["id_or_path"],
    },
    async execute(input, context) {
      const memory = await requireReadableMemory(context)
      if (!memory.ok) return memory.error
      const parsed = parseReadInput(input)
      if (!parsed.ok) return failure("invalid_tool_input", parsed.message)
      return runMemoryCall(async () => {
        const result = await memory.port.read(parsed.idOrPath)
        if (result === undefined) {
          return failure(
            "memory_not_found",
            `Memory entry not found: ${parsed.idOrPath}`,
          )
        }
        const { entry } = result
        const ageDays = Math.max(0, result.ageDays)
        const verificationRequired =
          result.verificationRequired ||
          isMemoryVerificationRequired(entry.kind, ageDays)
        const output: JsonObject = {
          id: entry.id,
          scope: entry.scope,
          ...(entry.projectKey === undefined
            ? {}
            : { projectKey: entry.projectKey }),
          relativePath: entry.relativePath,
          kind: entry.kind,
          title: entry.title,
          summary: entry.summary,
          body: entry.body,
          origin: entry.origin,
          userModified: entry.userModified,
          pinned: entry.pinned,
          revision: entry.revision,
          updatedAt: new Date(entry.updatedAtMs).toISOString(),
          updatedAtMs: entry.updatedAtMs,
          ageDays,
          verificationRequired,
        }
        return success(output, JSON.stringify(output))
      })
    },
  }
}

function createMemoryRememberTool(): RuntimeTool {
  return {
    toolName: plainToolName("memory_remember"),
    exposure: "direct",
    effect: "mutate",
    approvalRequirement(input) {
      const record = recordInput(input)
      const title =
        typeof record?.title === "string" && record.title.trim().length > 0
          ? record.title.trim()
          : undefined
      const scope =
        typeof record?.scope === "string" ? record.scope : DEFAULT_REMEMBER_SCOPE
      const kind = typeof record?.kind === "string" ? record.kind : "memory"
      return {
        kind: "approval",
        action: "memory_change",
        ...(title === undefined ? {} : { subject: title }),
        reason: `Save ${scope} ${kind} memory${title ? `: ${title}` : ""}`,
      }
    },
    description:
      "Create a new Mate memory entry for future sessions. Requires approval. A matching title does not update an existing entry. Keep entries concise and factual; strict project rules belong in AGENTS.md instead.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        title: {
          type: "string",
          minLength: 1,
          maxLength: MAX_TITLE_CHARACTERS,
          description: "Short descriptive title for this memory entry.",
        },
        body: {
          type: "string",
          minLength: 1,
          maxLength: MAX_BODY_CHARACTERS,
          description: "Concise markdown body for the memory entry.",
        },
        kind: {
          type: "string",
          enum: [...memoryKinds],
          description:
            "Category of memory: profile, preference, feedback, project, reference, or procedure.",
        },
        scope: {
          type: "string",
          enum: [...memoryScopes],
          default: DEFAULT_REMEMBER_SCOPE,
          description:
            "Defaults to project. Global memory requires an explicit global scope.",
        },
      },
      required: ["title", "body", "kind"],
    },
    async execute(input, context) {
      const memory = await requireWritableMemory(context)
      if (!memory.ok) return memory.error
      const parsed = parseRememberInput(input)
      if (!parsed.ok) return failure("invalid_tool_input", parsed.message)
      return runMemoryCall(async () => {
        const entry = await memory.port.remember({
          ...parsed.value,
          ...(context.threadId === undefined
            ? {}
            : { threadId: context.threadId }),
          ...(context.turnId === undefined ? {} : { turnId: context.turnId }),
        })
        const output: JsonObject = {
          id: entry.id,
          scope: entry.scope,
          ...(entry.projectKey === undefined
            ? {}
            : { projectKey: entry.projectKey }),
          relativePath: entry.relativePath,
          kind: entry.kind,
          title: entry.title,
          revision: entry.revision,
          updatedAt: new Date(entry.updatedAtMs).toISOString(),
          updatedAtMs: entry.updatedAtMs,
        }
        return success(output, JSON.stringify(output))
      })
    },
  }
}

function createMemoryForgetTool(): RuntimeTool {
  return {
    toolName: plainToolName("memory_forget"),
    exposure: "direct",
    effect: "mutate",
    approvalRequirement(input) {
      const record = recordInput(input)
      const idOrPath =
        typeof record?.id_or_path === "string" &&
        record.id_or_path.trim().length > 0
          ? record.id_or_path.trim()
          : undefined
      return {
        kind: "approval",
        action: "memory_change",
        ...(idOrPath === undefined ? {} : { subject: idOrPath }),
        reason: `Forget memory entry${idOrPath ? `: ${idOrPath}` : ""}`,
      }
    },
    description:
      "Forget (delete and tombstone) a Mate memory entry by ID or relative path. Requires approval.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        id_or_path: {
          type: "string",
          minLength: 1,
          maxLength: MAX_IDENTIFIER_CHARACTERS,
          description: "Memory entry ID or relative path to forget.",
        },
        expected_revision: {
          type: "integer",
          minimum: 1,
          description:
            "Optional expected revision for optimistic concurrency check.",
        },
        reason: {
          type: "string",
          enum: [...memoryForgetReasons],
          description:
            "Optional reason: user_forget, superseded, source_deleted, or privacy.",
        },
      },
      required: ["id_or_path"],
    },
    async execute(input, context) {
      const memory = await requireWritableMemory(context)
      if (!memory.ok) return memory.error
      const parsed = parseForgetInput(input)
      if (!parsed.ok) return failure("invalid_tool_input", parsed.message)
      return runMemoryCall(async () => {
        const forgotten = await memory.port.forget(parsed.value)
        const output: JsonObject = {
          entryId: forgotten.entryId,
          title: forgotten.title,
        }
        return success(output, JSON.stringify(output))
      })
    },
  }
}

async function requireReadableMemory(
  context: ToolExecutionContext,
): Promise<
  | Readonly<{ ok: true; port: MemoryRuntimePort }>
  | Readonly<{ ok: false; error: ToolExecutionResult }>
> {
  if (context.memory === undefined) {
    return {
      ok: false,
      error: failure(
        "memory_unavailable",
        "Mate memory is unavailable in this session.",
      ),
    }
  }
  const capabilities = await context.memory.getCapabilities()
  if (!capabilities.canRead) {
    return {
      ok: false,
      error: failure(
        "memory_read_disabled",
        "Mate memory reading is disabled for this thread.",
      ),
    }
  }
  return { ok: true, port: context.memory }
}

async function requireWritableMemory(
  context: ToolExecutionContext,
): Promise<
  | Readonly<{ ok: true; port: MemoryRuntimePort }>
  | Readonly<{ ok: false; error: ToolExecutionResult }>
> {
  if (context.memory === undefined) {
    return {
      ok: false,
      error: failure(
        "memory_unavailable",
        "Mate memory is unavailable in this session.",
      ),
    }
  }
  const capabilities = await context.memory.getCapabilities()
  if (!capabilities.canWrite) {
    return {
      ok: false,
      error: failure(
        "memory_write_disabled",
        "Mate memory writing is disabled for this thread.",
      ),
    }
  }
  return { ok: true, port: context.memory }
}

async function runMemoryCall(
  run: () => Promise<ToolExecutionResult>,
): Promise<ToolExecutionResult> {
  try {
    return await run()
  } catch (error) {
    if (error instanceof MemoryRuntimeError) {
      return failure(error.code, error.message)
    }
    throw error
  }
}

function parseSearchInput(input: unknown):
  | Readonly<{
      ok: true
      value: Readonly<{
        query: string
        scope?: "all" | MemoryScope
        limit: number
      }>
    }>
  | Readonly<{ ok: false; message: string }> {
  const record = recordInput(input)
  if (record === undefined)
    return invalid("memory_search input must be an object.")
  if (hasUnknownKeys(record, ["query", "scope", "limit"])) {
    return invalid("memory_search received an unknown argument.")
  }
  const query = nonEmptyString(record.query, MAX_IDENTIFIER_CHARACTERS)
  if (query === undefined) return invalid("query must be a non-empty string.")
  if (
    record.scope !== undefined &&
    record.scope !== "all" &&
    !memoryScopes.includes(record.scope as MemoryScope)
  ) {
    return invalid('scope must be "all", "global", or "project".')
  }
  if (
    record.limit !== undefined &&
    (typeof record.limit !== "number" ||
      !Number.isInteger(record.limit) ||
      record.limit < 1 ||
      record.limit > MAX_SEARCH_LIMIT)
  ) {
    return invalid(`limit must be an integer from 1-${MAX_SEARCH_LIMIT}.`)
  }
  return {
    ok: true,
    value: {
      query,
      ...(record.scope === undefined
        ? {}
        : { scope: record.scope as "all" | MemoryScope }),
      limit: record.limit ?? DEFAULT_SEARCH_LIMIT,
    },
  }
}

function parseReadInput(
  input: unknown,
):
  | Readonly<{ ok: true; idOrPath: string }>
  | Readonly<{ ok: false; message: string }> {
  const record = recordInput(input)
  if (record === undefined)
    return invalid("memory_read input must be an object.")
  if (hasUnknownKeys(record, ["id_or_path"])) {
    return invalid("memory_read received an unknown argument.")
  }
  const idOrPath = nonEmptyString(record.id_or_path, MAX_IDENTIFIER_CHARACTERS)
  if (idOrPath === undefined) {
    return invalid("id_or_path must be a non-empty string.")
  }
  return { ok: true, idOrPath }
}

function parseRememberInput(input: unknown):
  | Readonly<{
      ok: true
      value: Readonly<{
        title: string
        body: string
        kind: MemoryKind
        scope: MemoryScope
      }>
    }>
  | Readonly<{ ok: false; message: string }> {
  const record = recordInput(input)
  if (record === undefined)
    return invalid("memory_remember input must be an object.")
  if (hasUnknownKeys(record, ["title", "body", "kind", "scope"])) {
    return invalid("memory_remember received an unknown argument.")
  }
  const title = nonEmptyString(record.title, MAX_TITLE_CHARACTERS)
  if (title === undefined) return invalid("title must be a non-empty string.")
  const body = nonEmptyString(record.body, MAX_BODY_CHARACTERS)
  if (body === undefined) return invalid("body must be a non-empty string.")
  if (
    typeof record.kind !== "string" ||
    !memoryKinds.includes(record.kind as MemoryKind)
  ) {
    return invalid(`kind must be one of: ${memoryKinds.join(", ")}.`)
  }
  if (
    record.scope !== undefined &&
    (typeof record.scope !== "string" ||
      !memoryScopes.includes(record.scope as MemoryScope))
  ) {
    return invalid(`scope must be one of: ${memoryScopes.join(", ")}.`)
  }
  return {
    ok: true,
    value: {
      title,
      body,
      kind: record.kind as MemoryKind,
      // Never let the service widen a project approval to global in a temporary workspace.
      scope: (record.scope ?? DEFAULT_REMEMBER_SCOPE) as MemoryScope,
    },
  }
}

function parseForgetInput(input: unknown):
  | Readonly<{
      ok: true
      value: Readonly<{
        idOrPath: string
        expectedRevision?: number
        reason?: MemoryForgetReason
      }>
    }>
  | Readonly<{ ok: false; message: string }> {
  const record = recordInput(input)
  if (record === undefined)
    return invalid("memory_forget input must be an object.")
  if (hasUnknownKeys(record, ["id_or_path", "expected_revision", "reason"])) {
    return invalid("memory_forget received an unknown argument.")
  }
  const idOrPath = nonEmptyString(record.id_or_path, MAX_IDENTIFIER_CHARACTERS)
  if (idOrPath === undefined) {
    return invalid("id_or_path must be a non-empty string.")
  }
  if (
    record.expected_revision !== undefined &&
    (typeof record.expected_revision !== "number" ||
      !Number.isInteger(record.expected_revision) ||
      record.expected_revision < 1)
  ) {
    return invalid("expected_revision must be a positive integer.")
  }
  if (
    record.reason !== undefined &&
    (typeof record.reason !== "string" ||
      !memoryForgetReasons.includes(record.reason as MemoryForgetReason))
  ) {
    return invalid(`reason must be one of: ${memoryForgetReasons.join(", ")}.`)
  }
  return {
    ok: true,
    value: {
      idOrPath,
      ...(record.expected_revision === undefined
        ? {}
        : { expectedRevision: record.expected_revision }),
      ...(record.reason === undefined
        ? {}
        : { reason: record.reason as MemoryForgetReason }),
    },
  }
}

function recordInput(input: unknown): Record<string, unknown> | undefined {
  return typeof input === "object" && input !== null && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : undefined
}

function hasUnknownKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
): boolean {
  return Object.keys(record).some((key) => !allowed.includes(key))
}

function nonEmptyString(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined
  return value.trim().length > 0 && value.length <= max ? value : undefined
}

function invalid(message: string): Readonly<{ ok: false; message: string }> {
  return { ok: false, message }
}

function success(output: JsonValue, content: string): ToolExecutionResult {
  return { ok: true, output, content }
}

function failure(code: string, message: string): ToolExecutionResult {
  return { ok: false, code, message, content: `${code}: ${message}` }
}
