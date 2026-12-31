import type { EngineEvent } from "../../protocol/engine.ts"
import type { RuntimePermissionRequest } from "../../protocol/permissions.ts"
import type { InputContent } from "../../protocol/user-input.ts"
import { projectEngineSession } from "../../shared/acp-execution-view.ts"
import { acpRecord, acpString } from "../../shared/acp-message-content.ts"
import { type EngineRegistry, EngineRegistryError } from "../engine-registry.ts"
import type { EngineSendResult } from "../engines/engine.ts"

export type ExternalPermission = RuntimePermissionRequest &
  Readonly<{
    external: true
    allowOptionId?: string
    denyOptionId?: string
  }>

export type ExternalTurnState =
  | Readonly<{
      state: "started"
      turnId: string
      permissions: readonly ExternalPermission[]
    }>
  | Readonly<{ state: "completed"; turnId: string; text: string | null }>
  | Readonly<{ state: "failed" | "interrupted" | "unknown" | "steered" }>

export async function submitExternalTurn(
  engines: EngineRegistry,
  request: Readonly<{
    sessionId: string
    requestId: string
    content: InputContent
    expectedTurnId?: string
  }>,
): Promise<EngineSendResult> {
  const { sessionId, requestId, content, expectedTurnId } = request
  try {
    const result = await engines.sendToTurn(
      { sessionId, requestId, text: content.text, content },
      expectedTurnId,
    )
    // Only a replayed receipt could be queued. Never treat that as admission.
    if (
      result.status === "queued" ||
      (result.status === "accepted" &&
        (expectedTurnId === undefined
          ? result.steered
          : result.turnId !== expectedTurnId))
    )
      return { status: "rejected", reason: "outcome_unknown" }
    return result
  } catch (error) {
    if (error instanceof EngineRegistryError)
      return { status: "rejected", reason: "engine_unavailable" }
    const receipt = engines
      .read(sessionId)
      .requests.find((item) => item.requestId === requestId)
    if (receipt?.status === "unknown" || receipt?.status === "pending")
      return { status: "rejected", reason: "outcome_unknown" }
    if (receipt?.status === "rejected")
      return { status: "rejected", reason: "engine_rejected" }
    throw error
  }
}

function permission(
  sessionId: string,
  cwd: string,
  event: Extract<EngineEvent, { type: "permission.requested" }>,
  createdAt: number,
): ExternalPermission {
  const { options, toolCall } = event
  const option = (kind: string) => {
    const matching = options.filter((choice) => choice.kind === kind)
    const id = matching.length === 1 && acpString(matching[0]?.id)
    return id && options.filter((choice) => choice.id === id).length === 1
      ? id
      : undefined
  }
  // An ACP title alone may be abbreviated. Forward only a complete command
  // with an unambiguous one-time decision; leave forms and grants on desktop.
  const input = acpRecord(toolCall?.rawInput)
  const command = acpString(input.command)
  const toolCallId = acpString(toolCall?.toolCallId)
  const complete =
    command &&
    toolCallId &&
    !toolCallId.startsWith("interaction_") &&
    (toolCall?.kind === undefined || toolCall.kind === "execute") &&
    Object.keys(input).every((key) => key === "command" || key === "cwd") &&
    (input.cwd === undefined || acpString(input.cwd)) &&
    !toolCall?.content &&
    !toolCall?.locations
  const allowOptionId = complete && option("allow_once")
  const denyOptionId = option("reject_once")
  return {
    external: true,
    permissionRequestId: event.requestId,
    sessionId,
    turnId: event.turnId,
    toolCallId: toolCallId ?? event.requestId,
    createdAt: new Date(createdAt).toISOString(),
    action: allowOptionId ? "运行命令" : "外部操作",
    ...(allowOptionId && {
      allowOptionId,
      workingDirectory: acpString(input.cwd) ?? cwd,
      subject: command,
      reason: event.description,
    }),
    ...(denyOptionId && { denyOptionId }),
  }
}

export function readExternalTurn(
  engines: EngineRegistry,
  sessionId: string,
  requestId: string,
): ExternalTurnState {
  if (!engines.hasSession(sessionId)) return { state: "unknown" }
  const snapshot = engines.read(sessionId)
  const receipt = snapshot.requests.find((item) => item.requestId === requestId)
  if (receipt?.status === "rejected") return { state: "failed" }
  if (
    !receipt?.turnId ||
    (receipt.status !== "terminal" && receipt.status !== "accepted")
  )
    return { state: "unknown" }
  const { turnId } = receipt
  const events = snapshot.events.filter(
    ({ event }) =>
      (event.type === "permission.resolved" && !event.turnId) ||
      ("turnId" in event &&
        event.turnId === turnId &&
        !(event.type === "session.update" && event.replayed)),
  )
  // A steered input shares the first request's turn. On recovery only the
  // original request can deliver its answer.
  if (
    events.some(
      ({ event }) =>
        event.type === "input.submitted" &&
        event.requestId === requestId &&
        event.steered,
    )
  )
    return { state: "steered" }
  const status = events.findLast(
    ({ event }) => event.type === "turn.status",
  )?.event
  if (status?.type !== "turn.status")
    return receipt.status === "accepted"
      ? { state: "started", turnId, permissions: [] }
      : { state: "unknown" }
  if (status.status === "disconnected") return { state: "unknown" }
  if (status.status === "failed") return { state: "failed" }
  if (status.status === "cancelled") return { state: "interrupted" }
  const view = projectEngineSession({ ...snapshot, events })
  if (status.status === "completed") {
    const last = view.executionView.entries.at(-1)
    const text = last?.kind === "assistant" ? last.text.trim() : ""
    const truncated =
      status.stopReason === "max_tokens" ||
      status.stopReason === "max_turn_requests"
    return {
      state: "completed",
      turnId,
      text: truncated ? `${text}\n（回复已截断）`.trim() : text || null,
    }
  }
  return {
    state: "started",
    turnId,
    permissions: view.permissions.map((event) => {
      const requested = events.find(
        ({ event: item }) =>
          item.type === "permission.requested" &&
          item.requestId === event.requestId,
      )
      return permission(
        sessionId,
        snapshot.session.cwd,
        event,
        requested?.createdAt ?? snapshot.session.updatedAt,
      )
    }),
  }
}

export function watchExternalTurn(
  engines: EngineRegistry,
  sessionId: string,
  requestId: string,
  receive: (state: ExternalTurnState) => void,
): { close(): void } {
  let closed = false
  let scheduled = false
  const refresh = () => {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (!closed) receive(readExternalTurn(engines, sessionId, requestId))
    })
  }
  const subscription = engines.subscribe(sessionId, ({ event }) => {
    const type = event?.event.type
    if (
      type === "turn.status" ||
      type === "permission.requested" ||
      type === "permission.resolved" ||
      type === "observation.ended"
    )
      refresh()
  })
  // A fast engine can finish or block on approval before send() returns.
  refresh()
  return {
    close() {
      closed = true
      subscription.close()
    },
  }
}

export async function respondExternalPermission(
  engines: EngineRegistry,
  request: ExternalPermission,
  behavior: "allow" | "deny",
): Promise<boolean> {
  const optionId =
    behavior === "allow" ? request.allowOptionId : request.denyOptionId
  if (!optionId) return false
  return engines.respondPermission({
    sessionId: request.sessionId,
    turnId: request.turnId,
    requestId: request.permissionRequestId,
    optionId,
  })
}
