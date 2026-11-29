import { realpath, stat } from "node:fs/promises"
import { isAssetSource } from "../protocol/asset-types.ts"
import { isInputContent } from "../core/user-input.ts"
import { InvalidImageDataError } from "../kernel/image-metadata.ts"
import {
  type EventMetadata,
  type InputContent,
  InputRole,
  isGeneratedSessionId,
  isJsonValue,
  isRequestId,
  isYakitoriError,
  type ModelSelection,
  RevertReason,
  YakitoriErrorCode,
} from "../kernel/index.ts"
import type { RuntimePermissionReason } from "../runtime/permission-gate.ts"
import { GoalToolError } from "../runtime/tools/goal.ts"
import type { ApplicationResult } from "./application-result.ts"
import { ModelRouteError } from "./model-router.ts"
import {
  type OperationalFailureReporter,
  reportOperationalFailure,
} from "./operational-errors.ts"
import { ApiErrorCode } from "./protocol.ts"
import { ApiBoundaryError, invalidInput } from "./thread-handler-errors.ts"
import type { SessionCreateDefaults } from "./session-handler-contract.ts"
const sessionListOrder = "updated_at_desc"
const maxCancelReasonLength = 512

export function requireCreateSessionRequest(input: unknown) {
  const record = requireRecord(
    input,
    "Session create request must be an object.",
  )
  return {
    ...optionalStringField(record, "title"),
    ...optionalStringField(record, "workingDirectory"),
    ...optionalStringField(record, "projectId"),
    ...optionalStringField(record, "mateId"),
    ...optionalStringField(record, "mateRevisionId"),
    ...optionalSessionIdField(record, "parentSessionId"),
    ...optionalMetadataField(record, "metadata"),
  }
}

export async function applySessionCreateDefaults(
  request: {
    readonly title?: string
    readonly workingDirectory?: string
    readonly projectId?: string
    readonly mateId?: string
    readonly mateRevisionId?: string
    readonly parentSessionId?: string
    readonly metadata?: EventMetadata
  },
  defaults: SessionCreateDefaults | undefined,
) {
  if (defaults === undefined) return request

  const workingDirectory = await resolveSessionWorkspace(
    request.workingDirectory,
    defaults.workingDirectory,
  )

  if (request.mateId !== undefined && request.mateId !== defaults.mateId) {
    throw invalidInput(
      "mateId cannot override the configured active Mate in the current single-Mate stage.",
      { field: "mateId" },
    )
  }

  if (
    request.mateRevisionId !== undefined &&
    request.mateRevisionId !== defaults.mateRevisionId
  ) {
    throw invalidInput(
      "mateRevisionId cannot override the configured active Mate revision in the current single-Mate stage.",
      { field: "mateRevisionId" },
    )
  }

  return {
    ...request,
    workingDirectory,
    mateId: defaults.mateId,
    mateRevisionId: defaults.mateRevisionId,
  }
}

async function resolveSessionWorkspace(
  requested: string | undefined,
  fallback: string,
): Promise<string> {
  if (requested === undefined) return fallback
  const resolved = await resolveOptionalWorkspace(requested)
  if (resolved === undefined) {
    throw invalidInput("workingDirectory must be an existing directory.", {
      field: "workingDirectory",
      requested,
    })
  }
  return resolved
}

async function resolveOptionalWorkspace(
  workspace: string,
): Promise<string | undefined> {
  try {
    const resolved = await realpath(workspace)
    return (await stat(resolved)).isDirectory() ? resolved : undefined
  } catch {
    return undefined
  }
}

function requireArchivedFilter(value: unknown): boolean {
  if (value !== undefined && typeof value !== "boolean")
    throw invalidInput("archived must be a boolean.")
  return value === true
}

export function requireListSessionsRequest(input: unknown) {
  const record = requireRecord(input, "Session list request must be an object.")
  const limit = requireOptionalLimit(record.limit)
  const cursor = requireOptionalString(record.cursor, "cursor")
  const workingDirectory = requireOptionalString(
    record.workingDirectory,
    "workingDirectory",
  )
  const projectId = requireOptionalString(record.projectId, "projectId")
  const archived = requireArchivedFilter(record.archived)
  const sectionId =
    record.sectionId === null
      ? null
      : requireOptionalString(record.sectionId, "sectionId")

  return {
    archived,
    sectionId,
    limit,
    ...(cursor === undefined ? {} : { cursor }),
    ...(workingDirectory === undefined ? {} : { workingDirectory }),
    ...(projectId === undefined ? {} : { projectId }),
  }
}

export function requireSearchSessionsRequest(input: unknown) {
  const record = requireRecord(
    input,
    "Session search request must be an object.",
  )
  const cursor = requireOptionalString(record.cursor, "cursor")
  return {
    archived: requireArchivedFilter(record.archived),
    toolActivity: requireToolActivityFilter(record.toolActivity),
    searchTerm: requireSearchTerm(record.searchTerm),
    limit: requireSearchLimit(record.limit),
    ...(cursor === undefined ? {} : { cursor }),
  }
}

export function requireSearchSessionOccurrencesRequest(input: unknown) {
  const record = requireRecord(
    input,
    "Session occurrence search request must be an object.",
  )
  const cursor = requireOptionalString(record.cursor, "cursor")
  return {
    sessionId: requireSessionId(record.sessionId, "sessionId"),
    toolActivity: requireToolActivityFilter(record.toolActivity),
    searchTerm: requireSearchTerm(record.searchTerm),
    limit: requireSearchLimit(record.limit),
    ...(cursor === undefined ? {} : { cursor }),
  }
}

function requireToolActivityFilter(value: unknown): boolean {
  if (value === undefined) return false
  if (typeof value === "boolean") return value
  throw invalidInput("toolActivity must be a boolean.", {
    field: "toolActivity",
  })
}

function requireSearchTerm(value: unknown): string {
  if (typeof value === "string" && value.trim() !== "") return value.trim()
  throw invalidInput("searchTerm must be a non-empty string.", {
    field: "searchTerm",
  })
}

function requireSearchLimit(value: unknown): number {
  if (value === undefined) return 50
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value > 0 &&
    value <= 100
  ) {
    return value
  }
  throw invalidInput("Search limit must be an integer from 1 to 100.", {
    limit: isJsonValue(value) ? value : null,
  })
}

export function requireReadSessionRequest(input: unknown) {
  const record = requireRecord(input, "Session read request must be an object.")
  return {
    sessionId: requireSessionId(record.sessionId, "sessionId"),
  }
}

export function requireDeleteSessionRequest(input: unknown) {
  const record = requireRecord(
    input,
    "Session delete request must be an object.",
  )
  return {
    sessionId: requireSessionId(record.sessionId, "sessionId"),
  }
}

export function requireRevertSessionRequest(
  input: unknown,
  maxInputBytes: number,
) {
  const record = requireRecord(
    input,
    "Session revert request must be an object.",
  )
  const reason = record.reason
  if (reason !== RevertReason.Undo && reason !== RevertReason.Edit) {
    throw invalidInput('reason must be "undo" or "edit".', { field: "reason" })
  }
  const content =
    record.content === undefined
      ? undefined
      : requireAdmissionInputContent(record.content, maxInputBytes)
  const modelSelection = optionalModelSelectionField(record, "modelSelection")
  if (reason === RevertReason.Edit && content === undefined) {
    throw invalidInput("content is required when reason is edit.", {
      field: "content",
    })
  }
  if (reason === RevertReason.Undo && content !== undefined) {
    throw invalidInput("content is not allowed when reason is undo.", {
      field: "content",
    })
  }
  if (
    reason === RevertReason.Undo &&
    modelSelection.modelSelection !== undefined
  ) {
    throw invalidInput("modelSelection is not allowed when reason is undo.", {
      field: "modelSelection",
    })
  }
  return {
    sessionId: requireSessionId(record.sessionId, "sessionId"),
    atInputId: requireInputId(record.atInputId, "atInputId"),
    reason,
    ...(content === undefined ? {} : { content }),
    ...modelSelection,
  }
}

export function requireAdmitInputRequest(
  input: unknown,
  maxInputBytes: number,
  maxContextBytes = maxInputBytes,
) {
  const record = requireRecord(
    input,
    "Input admission request must be an object.",
  )
  const parentInputId = requireOptionalString(
    record.parentInputId,
    "parentInputId",
  )
  return {
    sessionId: requireSessionId(record.sessionId, "sessionId"),
    requestId: requireRequestId(record.requestId),
    content: requireAdmissionInputContent(
      record.content,
      maxInputBytes,
      maxContextBytes,
    ),
    ...optionalModelSelectionField(record, "modelSelection"),
    ...optionalInputRoleField(record, "role"),
    ...(parentInputId === undefined ? {} : { parentInputId }),
    ...optionalMetadataField(record, "metadata"),
  }
}

export function requireSteerInputRequest(
  input: unknown,
  maxInputBytes: number,
) {
  const record = requireRecord(input, "Steer request must be an object.")
  return {
    sessionId: requireSessionId(record.sessionId, "sessionId"),
    requestId: requireRequestId(record.requestId),
    expectedTurnId: requireString(record.expectedTurnId, "expectedTurnId"),
    content: requireAdmissionInputContent(record.content, maxInputBytes),
    ...optionalModelSelectionField(record, "modelSelection"),
    ...optionalMetadataField(record, "metadata"),
  }
}

export function optionalModelSelectionField(
  record: Record<string, unknown>,
  field: string,
): { readonly modelSelection?: ModelSelection } {
  const value = record[field]
  if (value === undefined) return {}
  if (!isRecord(value)) {
    throw invalidInput(`${field} must be an object.`, { field })
  }
  return {
    modelSelection: {
      provider: requireString(value.provider, `${field}.provider`),
      model: requireString(value.model, `${field}.model`),
      ...(value.effort === undefined
        ? {}
        : { effort: requireString(value.effort, `${field}.effort`) }),
      ...(value.speed === undefined
        ? {}
        : { speed: requireString(value.speed, `${field}.speed`) }),
    },
  }
}

export function requireAvailableProvider(
  provider: string | undefined,
  availableProviders: readonly string[] | undefined,
): void {
  if (
    provider === undefined ||
    availableProviders === undefined ||
    availableProviders.includes(provider)
  ) {
    return
  }
  throw invalidInput(`Provider ${provider} is not configured.`, {
    field: "modelSelection.provider",
    provider,
    availableProviders,
  })
}

export function requireCompactSessionRequest(input: unknown) {
  const record = requireRecord(
    input,
    "Session compact request must be an object.",
  )
  return {
    sessionId: requireSessionId(record.sessionId, "sessionId"),
    // Optional so older clients keep working; when present it gives the
    // admission the same idempotent-replay guarantee as regular inputs.
    ...(record.requestId === undefined
      ? {}
      : { requestId: requireRequestId(record.requestId) }),
  }
}

export function requireCancelInputRequest(input: unknown) {
  const record = requireRecord(input, "Input cancel request must be an object.")
  return {
    sessionId: requireSessionId(record.sessionId, "sessionId"),
    inputId: requireInputId(record.inputId, "inputId"),
    ...optionalReasonField(record, "reason"),
  }
}

export function requireCancelTurnRequest(input: unknown) {
  const record = requireRecord(input, "Turn cancel request must be an object.")
  return {
    sessionId: requireSessionId(record.sessionId, "sessionId"),
    turnId: requireString(record.turnId, "turnId"),
    ...optionalReasonField(record, "reason"),
  }
}

export function requireResolvePermissionRequest(input: unknown) {
  const record = requireRecord(
    input,
    "Permission resolve request must be an object.",
  )
  const behavior = record.behavior
  if (behavior !== "allow" && behavior !== "deny") {
    throw invalidInput('behavior must be "allow" or "deny".', {
      field: "behavior",
    })
  }
  const decision: "allow" | "deny" = behavior
  return {
    sessionId: requireSessionId(record.sessionId, "sessionId"),
    turnId: requireString(record.turnId, "turnId"),
    permissionRequestId: requireString(
      record.permissionRequestId,
      "permissionRequestId",
    ),
    behavior: decision,
    ...(record.reason === undefined
      ? {}
      : { reason: requireDecisionReason(record.reason) }),
  }
}

function requireDecisionReason(value: unknown): RuntimePermissionReason {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidInput("reason must be an object.")
  }
  const record = value as Record<string, unknown>
  if (typeof record.kind !== "string" || record.kind.trim().length === 0) {
    throw invalidInput("reason.kind must be a non-empty string.")
  }
  return {
    kind: record.kind,
    ...(typeof record.message === "string" ? { message: record.message } : {}),
  }
}

export function requireString(value: unknown, field: string): string {
  if (typeof value === "string" && value.trim().length > 0) return value
  throw invalidInput(`${field} must be a non-empty string.`, { field })
}

export function requireRequestId(value: unknown): string {
  if (typeof value === "string" && isRequestId(value)) return value
  throw invalidInput(
    "requestId must be 1 to 128 letters, numbers, dots, underscores, colons, or hyphens.",
    { field: "requestId" },
  )
}

export function requireReadSessionEventsRequest(input: unknown) {
  const record = requireRecord(
    input,
    "Session events request must be an object.",
  )
  return {
    sessionId: requireSessionId(record.sessionId, "sessionId"),
    after: requireOptionalSequence(record.after, "after"),
    through: requireOptionalSequence(record.through, "through"),
    limit: requireOptionalEventLimit(record.limit),
  }
}

function requireOptionalEventLimit(value: unknown): number | undefined {
  if (value === undefined) return undefined
  const parsed = typeof value === "string" ? Number(value) : value
  if (
    Number.isInteger(parsed) &&
    (parsed as number) > 0 &&
    (parsed as number) <= 1_000
  ) {
    return parsed as number
  }
  throw invalidInput("limit must be an integer from 1 to 1000.", {
    field: "limit",
  })
}

export function requireRecord(
  value: unknown,
  message: string,
): Record<string, unknown> {
  if (isRecord(value)) return value
  throw invalidInput(message)
}

export function requireSessionId(value: unknown, field: string): string {
  if (typeof value === "string" && isGeneratedSessionId(value)) {
    return value
  }
  throw invalidInput(`${field} must be a session id.`, {
    field,
  })
}

export function requireInputId(value: unknown, field: string): string {
  if (typeof value === "string" && isGeneratedInputId(value)) {
    return value
  }
  throw invalidInput(`${field} must be an input id.`, {
    field,
  })
}

function requireOptionalLimit(value: unknown): number {
  if (value === undefined) return 50
  if (Number.isInteger(value) && typeof value === "number" && value > 0) {
    if (value <= 100) return value
  }
  throw invalidInput("Session list limit must be an integer from 1 to 100.", {
    limit: isJsonValue(value) ? value : null,
  })
}

export function requireOptionalSequence(
  value: unknown,
  field: string,
): number | undefined {
  if (value === undefined) return undefined
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value
  }
  if (typeof value === "string" && /^[0-9]+$/.test(value)) {
    return Number(value)
  }
  throw invalidInput(`${field} must be a non-negative integer sequence.`, {
    [field]: isJsonValue(value) ? value : null,
  })
}

function requireAdmissionInputContent(
  value: unknown,
  maxInputBytes: number,
  maxContextBytes = maxInputBytes,
): InputContent {
  if (!isInputContent(value))
    throw invalidInput(
      "content must contain input text, elements, attachments and valid references.",
    )
  if (Buffer.byteLength(value.text, "utf8") > maxInputBytes)
    throw invalidInput(`content.text must not exceed ${maxInputBytes} bytes.`, {
      field: "content.text",
      maxBytes: maxInputBytes,
    })
  if (
    value.references !== undefined &&
    Buffer.byteLength(JSON.stringify(value.references), "utf8") >
      maxContextBytes
  )
    throw invalidInput(
      `content.references must not exceed ${maxContextBytes} bytes.`,
    )
  for (const attachment of value.attachments) {
    if (Buffer.byteLength(attachment.name, "utf8") > 255)
      throw invalidInput("Attachment name is too long.")
    if (!isAssetSource(attachment.file))
      throw invalidInput("Invalid attachment source.")
    if (!("url" in attachment.file) && attachment.sizeBytes <= 0)
      throw invalidInput("Stored attachment sizeBytes must be positive.")
  }
  return value
}

function optionalStringField(
  record: Record<string, unknown>,
  field: string,
): Record<string, string> {
  const value = requireOptionalString(record[field], field)
  if (value === undefined) return {}
  return { [field]: value }
}

function optionalReasonField(
  record: Record<string, unknown>,
  field: string,
): Record<string, string> {
  const value = requireOptionalString(record[field], field)
  if (value === undefined) return {}
  if (value.length > maxCancelReasonLength) {
    throw invalidInput(
      `${field} must not exceed ${maxCancelReasonLength} characters.`,
      { field },
    )
  }
  return { [field]: value }
}

function requireOptionalString(
  value: unknown,
  field: string,
): string | undefined {
  if (value === undefined) return undefined
  if (typeof value === "string") return value
  throw invalidInput(`${field} must be a string.`, {
    field,
  })
}

function optionalSessionIdField(
  record: Record<string, unknown>,
  field: string,
): Record<string, string> {
  if (record[field] === undefined) return {}
  return { [field]: requireSessionId(record[field], field) }
}

function optionalInputRoleField(
  record: Record<string, unknown>,
  field: string,
): { readonly role?: InputRole } {
  if (record[field] === undefined) return {}
  if (isInputRole(record[field])) return { role: record[field] }
  throw invalidInput(`${field} must be a valid input role.`, {
    field,
  })
}

function optionalMetadataField(
  record: Record<string, unknown>,
  field: string,
): { readonly metadata?: EventMetadata } {
  if (record[field] === undefined) return {}
  if (isJsonObject(record[field])) return { metadata: record[field] }
  throw invalidInput(`${field} must be a JSON object.`, {
    field,
  })
}

export function encodeSessionListCursor(
  anchor: string,
  limit: number,
  workingDirectory: string | undefined,
  projectId: string | undefined,
  archived: boolean,
  sectionId: string | null | undefined,
): string {
  return Buffer.from(
    JSON.stringify({
      version: 1,
      resource: "sessions",
      archived,
      sectionId,
      order:
        typeof sectionId === "string"
          ? "section_position_asc"
          : sessionListOrder,
      limit,
      anchor,
      ...(workingDirectory === undefined ? {} : { workingDirectory }),
      ...(projectId === undefined ? {} : { projectId }),
    }),
    "utf8",
  ).toString("base64url")
}

export function encodeSearchCursor(
  resource: string,
  searchTerm: string,
  limit: number,
  anchor: string,
): string {
  return Buffer.from(
    JSON.stringify({ version: 1, resource, searchTerm, limit, anchor }),
    "utf8",
  ).toString("base64url")
}

export function decodeSearchCursor(
  cursor: string,
  resource: string,
  searchTerm: string,
  limit: number,
): string {
  const payload = parseCursorPayload(cursor)
  if (
    payload.version === 1 &&
    payload.resource === resource &&
    payload.searchTerm === searchTerm &&
    payload.limit === limit &&
    typeof payload.anchor === "string"
  ) {
    return payload.anchor
  }
  throw invalidCursor("Search cursor does not match this request.", { cursor })
}

export function decodeSessionListCursor(
  cursor: string,
  limit: number,
  workingDirectory: string | undefined,
  projectId: string | undefined,
  archived: boolean,
  sectionId: string | null | undefined,
): string {
  const payload = parseCursorPayload(cursor)
  if (
    payload.version === 1 &&
    payload.resource === "sessions" &&
    payload.order ===
      (typeof sectionId === "string"
        ? "section_position_asc"
        : sessionListOrder) &&
    payload.limit === limit &&
    payload.workingDirectory === workingDirectory &&
    payload.projectId === projectId &&
    payload.archived === archived &&
    payload.sectionId === sectionId &&
    typeof payload.anchor === "string"
  ) {
    return payload.anchor
  }

  throw invalidCursor("Session list cursor does not match this request.", {
    cursor,
  })
}

function parseCursorPayload(cursor: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"))
    if (isRecord(parsed)) return parsed
  } catch {
    throw invalidCursor("Session list cursor is invalid.", {
      cursor,
    })
  }

  throw invalidCursor("Session list cursor is invalid.", {
    cursor,
  })
}

export function ok<T>(value: T): ApplicationResult<T> {
  return { ok: true, value }
}

export function fail(
  error: unknown,
  reporter?: OperationalFailureReporter,
  operation?: string,
): ApplicationResult<never> {
  const mapped = mapError(error)
  if (mapped.code === ApiErrorCode.InternalError && reporter !== undefined) {
    const sessionId =
      mapped.details !== undefined &&
      typeof mapped.details.sessionId === "string"
        ? mapped.details.sessionId
        : undefined
    const turnId =
      mapped.details !== undefined && typeof mapped.details.turnId === "string"
        ? mapped.details.turnId
        : undefined
    reportOperationalFailure(reporter, {
      component: "thread-handlers",
      operation: operation ?? "request",
      cause: error,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(turnId === undefined ? {} : { turnId }),
    })
  }
  return {
    ok: false,
    error: {
      code: mapped.code,
      message: mapped.message,
      ...(mapped.details === undefined ? {} : { details: mapped.details }),
    },
  }
}

function mapError(error: unknown): ApiBoundaryError {
  if (error instanceof InvalidImageDataError)
    return invalidInput(error.message, {
      field: "attachments",
      reason: "invalid_image",
    })
  if (error instanceof ModelRouteError)
    return invalidInput(error.message, { field: "modelSelection" })
  if (error instanceof ApiBoundaryError) return error
  if (error instanceof GoalToolError) return conflict(error.message)
  if (!isYakitoriError(error)) {
    return internalError("Unexpected server error.")
  }

  if (error.code === YakitoriErrorCode.InvalidArgument) {
    return invalidInput(error.message, error.details)
  }
  if (error.code === YakitoriErrorCode.NotFound) {
    return notFound(error.message, error.details)
  }
  if (error.code === YakitoriErrorCode.InvalidState) {
    return conflict(error.message, error.details)
  }

  return internalError(error.message, error.details)
}

function invalidCursor(
  message: string,
  details?: EventMetadata,
): ApiBoundaryError {
  return new ApiBoundaryError(ApiErrorCode.InvalidCursor, message, details)
}

export function notFound(
  message: string,
  details?: EventMetadata,
): ApiBoundaryError {
  return new ApiBoundaryError(ApiErrorCode.NotFound, message, details)
}

export function conflict(
  message: string,
  details?: EventMetadata,
): ApiBoundaryError {
  return new ApiBoundaryError(ApiErrorCode.Conflict, message, details)
}

export function internalError(
  message: string,
  details?: EventMetadata,
): ApiBoundaryError {
  return new ApiBoundaryError(ApiErrorCode.InternalError, message, details)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isGeneratedInputId(value: string): boolean {
  return /^input_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
    value,
  )
}

function isInputRole(value: unknown): value is InputRole {
  return (
    value === InputRole.Runtime ||
    value === InputRole.System ||
    value === InputRole.User
  )
}

function isJsonObject(value: unknown): value is EventMetadata {
  if (!isRecord(value)) return false
  return Object.values(value).every(isJsonValue)
}
