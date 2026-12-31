import type { RpcMethodParams } from "../protocol/rpc-methods.ts"
import { translate } from "./i18n/use-translation.ts"
import type { PendingAdmission } from "./input-recovery-memory.ts"
import type { AppRpcClient } from "./lib/rpc-client.ts"

// Auto lets the server choose the turn at admission. An explicit steer must
// never become a new turn if the one the user saw has already finished.
type NativeRoute = "auto" | "queue" | { expectedTurnId: string }

export function nativeInputRoute(
  mode: "auto" | "queue" | undefined,
  activeTurnId: string | undefined,
  steer: "auto" | "current",
): NativeRoute {
  if (activeTurnId === undefined) return "auto"
  if (mode === "queue") return "queue"
  return steer === "current" ? { expectedTurnId: activeTurnId } : "auto"
}

export async function submitNativeInput(
  client: AppRpcClient,
  sessionId: string,
  { requestId, content, modelSelection }: PendingAdmission,
  route: NativeRoute,
) {
  const params = {
    sessionId,
    requestId,
    content,
    ...(modelSelection === undefined ? {} : { modelSelection }),
  }
  const response =
    typeof route === "object"
      ? await client.request("session/input/steer", { ...params, ...route })
      : await client.request(
          route === "queue" ? "session/input/queue" : "session/input",
          params,
        )
  if (response.requestId !== requestId)
    throw new Error("Admission response did not match the request.")
  // A steer is a routing receipt only. The caller still owns its draft
  // until the journal confirms admission.
  return response
}

export async function submitEngineInput(
  client: AppRpcClient,
  params: RpcMethodParams["engineSession/send"],
) {
  const result = await client.request("engineSession/send", params)
  // An explicit rejection consumes the request. A transport failure leaves
  // it available for reconciliation by the original request ID.
  if (result.status === "rejected" && result.reason === "first_input_conflict")
    return {
      ...result,
      reason: translate(
        "This session already has messages. Start a new session to send this draft.",
      ),
    }
  return result
}
