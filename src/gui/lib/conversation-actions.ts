import type { ModelSelection, RevertReason } from "../../protocol/events.ts"
import type { QueuedInput } from "../../protocol/input-queue.ts"
import { createRequestId } from "../../protocol/request-id.ts"
import type { RpcMethodParams } from "../../protocol/rpc-methods.ts"
import {
  inputContent,
  type InputContent,
  type InputDraft,
} from "../../protocol/user-input.ts"
import type { AppRpcClient } from "./rpc-client.ts"

export function nativeQueue(client: AppRpcClient, sessionId: string) {
  return {
    cancel(inputId: string) {
      return client.request("session/input/cancel", {
        sessionId,
        inputId,
        reason: "user_cancel",
      })
    },
    start(inputId: string) {
      return client.request("session/queue/start", { sessionId, inputId })
    },
    reorder(inputIds: readonly string[]) {
      return client.request("session/queue/reorder", { sessionId, inputIds })
    },
    async update(item: QueuedInput, draft: InputDraft) {
      if (item.sessionId !== sessionId)
        throw new Error("Queued input belongs to a different session.")
      const { content, modelSelection } = item.input
      return client.request("session/queue/update", {
        sessionId,
        inputId: item.id,
        requestId: createRequestId(),
        content: inputContent(draft, content.references),
        ...(modelSelection === undefined ? {} : { modelSelection }),
      })
    },
  }
}

export async function revertNativeInput(
  client: AppRpcClient,
  input: Readonly<{
    sessionId: string
    atInputId: string
    reason: RevertReason
    content: InputContent | undefined
    modelSelection: ModelSelection | undefined
  }>,
) {
  const { sessionId, atInputId, reason, content, modelSelection } = input
  const response = await client.request("session/revert", {
    sessionId,
    atInputId,
    reason,
    ...(content === undefined ? {} : { content }),
    ...(reason === "edit" && modelSelection ? { modelSelection } : {}),
  })
  if (response.session.id !== sessionId)
    throw new Error("Reverted history belongs to a different session.")
  return response.session
}

export function cancelConversationTurn(
  client: AppRpcClient,
  kind: "native" | "engine",
  sessionId: string,
  turnId: string,
) {
  return kind === "engine"
    ? client.request("engineSession/cancel", { sessionId, turnId })
    : client.request("session/turn/cancel", {
        sessionId,
        turnId,
        reason: "user_cancel",
      })
}

// Native replies use the server request ID. Engine approvals additionally
// require the exact turn and the engine's offered option.
export function answerNativePermission(
  client: AppRpcClient,
  requestId: string,
  behavior: "allow" | "deny",
) {
  client.answerPermission(requestId, {
    behavior,
    reason: { kind: behavior === "allow" ? "user_allowed" : "user_denied" },
  })
}

export async function respondToEnginePermission(
  client: AppRpcClient,
  params: RpcMethodParams["engineSession/respondPermission"],
) {
  if (!(await client.request("engineSession/respondPermission", params)))
    throw new Error("This permission request is no longer pending.")
}

export async function configureEngineSession(
  client: AppRpcClient,
  params: RpcMethodParams["engineSession/configure"],
) {
  if (!(await client.request("engineSession/configure", params)))
    throw new Error("The engine did not accept this setting.")
}
