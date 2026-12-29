import type { EngineEvent, EngineSessionChange } from "../protocol/engine.ts"
import type {
  SessionAttentionNotification,
  SessionCompletedNotification,
} from "../protocol/rpc-methods.ts"
import { acpRecord, acpString } from "../shared/acp-message-content.ts"
import { notificationScanLimit } from "./session-notifications.ts"

type Reply = { turnId: string; text: string; messageId?: string }

// Keep only the last visible assistant segment. A tool call, steering input
// or thought after a progress message means that message was not the answer.
function updateReply(reply: Reply, event: EngineEvent) {
  let text: string | undefined
  if (event.type === "message.delta") {
    if (event.channel === "assistant") text = event.text
  } else if (event.type === "session.update") {
    if (event.replayed) return
    const { sessionUpdate, content, messageId } = event.update
    if (sessionUpdate === "agent_message_chunk") {
      const block = acpRecord(content)
      if (block.type !== "text" || typeof block.text !== "string") return
      const id = acpString(messageId)
      if (id) {
        if (reply.messageId && reply.messageId !== id) reply.text = ""
        reply.messageId = id
      }
      text = block.text
    } else if (
      sessionUpdate !== "tool_call" &&
      sessionUpdate !== "tool_call_update" &&
      sessionUpdate !== "plan" &&
      sessionUpdate !== "agent_thought_chunk" &&
      sessionUpdate !== "user_message_chunk"
    )
      return
  } else if (
    event.type !== "permission.requested" &&
    !(event.type === "input.submitted" && event.steered)
  )
    return
  if (text === undefined) {
    reply.text = ""
    delete reply.messageId
  } else if (reply.text.length < notificationScanLimit) {
    reply.text += text.slice(0, notificationScanLimit - reply.text.length)
  }
}

function approvalAction(
  event: Extract<EngineEvent, { type: "permission.requested" }>,
) {
  // Engine descriptions may embed entire commands, form values or JSON.
  // Use only known operation names, never the title or arguments themselves.
  const { kind, rawInput } = event.toolCall ?? {}
  if (
    kind === "execute" ||
    "command" in acpRecord(rawInput) ||
    /^(Command:|Terminal input:|bash\n|Bash\n)/.test(event.description)
  )
    return "command_execution"
  if (
    kind === "edit" ||
    kind === "delete" ||
    kind === "move" ||
    /^(File changes:|(?:edit|Edit|Write|MultiEdit)\n)/.test(event.description)
  )
    return "file_change"
  if (kind === "fetch" || /^WebFetch\n/.test(event.description))
    return "network_fetch"
  if (/^(mcp__|yakitori\.|computer\/)/.test(event.description))
    return "mcp_tool"
}

export class ExternalSessionNotifications {
  readonly #replies = new Map<string, Reply>()
  readonly #pending = new Map<string, Map<string, string>>()
  readonly #engineId: string
  readonly #completed:
    | ((event: SessionCompletedNotification) => void)
    | undefined
  readonly #attention:
    | ((event: SessionAttentionNotification) => void)
    | undefined

  constructor(
    engineId: string,
    completed?: (event: SessionCompletedNotification) => void,
    attention?: (event: SessionAttentionNotification) => void,
  ) {
    this.#engineId = engineId
    this.#completed = completed
    this.#attention = attention
  }

  forget(id: string) {
    this.#replies.delete(id)
    this.#resolve(id, () => true)
  }

  #resolve(
    id: string,
    matches: (turnId: string, requestId: string) => boolean,
  ) {
    const pending = this.#pending.get(id)
    if (!pending) return
    for (const [requestId, turnId] of pending) {
      if (!matches(turnId, requestId)) continue
      pending.delete(requestId)
      this.#attention?.({
        kind: "resolved",
        sessionId: id,
        engineId: this.#engineId,
        turnId,
        requestId,
      })
    }
    if (!pending.size) this.#pending.delete(id)
  }

  observe({ sessionId, session, event: observed }: EngineSessionChange) {
    const event = observed?.event
    if (!event) return
    const reply = this.#replies.get(sessionId)
    if (event.type === "permission.resolved") {
      this.#resolve(sessionId, (_, id) => id === event.requestId)
      return
    }
    if (event.type === "observation.ended") {
      this.#resolve(sessionId, (id) => id !== reply?.turnId)
      return
    }
    if (event.type === "interaction.settled") return
    if (event.type === "turn.status") {
      const { turnId } = event
      if (event.status === "accepted" || event.status === "running") {
        if (
          session?.activity?.activeTurnId === turnId &&
          reply?.turnId !== turnId
        )
          this.#replies.set(sessionId, { turnId, text: "" })
        return
      }
      // Some adapters expire approvals implicitly when a turn ends.
      this.#resolve(sessionId, (id) => id === turnId)
      if (!reply || reply.turnId !== turnId) return
      this.#replies.delete(sessionId)
    } else {
      if (reply && reply.turnId === event.turnId) updateReply(reply, event)
      if (event.type !== "permission.requested") return
    }
    if (!session) return
    const title = session.title ?? session.sideActivity?.title
    const target = {
      sessionId,
      engineId: this.#engineId,
      ...(session.parentSessionId && {
        parentSessionId: session.parentSessionId,
      }),
      ...(title && { title }),
    }
    if (event.type === "permission.requested") {
      const pending = this.#pending.get(sessionId) ?? new Map<string, string>()
      if (pending.has(event.requestId)) return
      pending.set(event.requestId, event.turnId)
      this.#pending.set(sessionId, pending)
      const action = approvalAction(event)
      this.#attention?.({
        ...target,
        kind: "approval",
        turnId: event.turnId,
        requestId: event.requestId,
        ...(action && { action }),
      })
    } else if (event.status === "failed") {
      this.#attention?.({
        ...target,
        kind: "failed",
        turnId: event.turnId,
        ...(event.message && { preview: event.message }),
      })
    } else if (event.status === "completed") {
      const reason =
        event.stopReason === "refusal"
          ? "refused"
          : event.stopReason === "max_tokens" ||
              event.stopReason === "max_turn_requests"
            ? "truncated"
            : undefined
      this.#completed?.({
        ...target,
        turnId: event.turnId,
        ...(reply?.text && { preview: reply.text }),
        ...(reason && { reason }),
      })
    }
  }
}
