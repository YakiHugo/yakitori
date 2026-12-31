import { randomUUID } from "node:crypto"
import { computerGrantLabel } from "../../protocol/connections.ts"
import type { ComputerApproval } from "./acp/computer.ts"
import type { EngineEvent, EnginePermissionResponse } from "./engine.ts"

export type HostPermission = {
  turnId: string
  options: Set<string>
  resolve: (optionId?: string) => void
}

export function answerPermission(
  pending: Map<string, HostPermission>,
  response: EnginePermissionResponse,
) {
  const request = pending.get(response.requestId)
  if (
    !request?.options.has(response.optionId) ||
    (response.turnId !== undefined && response.turnId !== request.turnId)
  )
    return false
  pending.delete(response.requestId)
  request.resolve(response.optionId)
  return true
}

// One grant per configured engine. Pending requests always stay with the
// owning session, even if two engines happen to use the same native turn ID.
export class HostPermissions {
  #computerEpoch?: AbortSignal

  request(
    session: {
      permissions: Map<string, HostPermission>
      turnId: string
      emit(event: EngineEvent): void
      bypass?: boolean
    },
    subject: string,
    signal: AbortSignal,
    computer?: ComputerApproval,
  ): Promise<boolean> {
    if (signal.aborted) return Promise.resolve(false)
    const granted = computer && this.#computerEpoch === computer.epoch
    if (
      computer
        ? granted && (computer.observation || session.bypass)
        : session.bypass
    )
      return Promise.resolve(true)
    const { permissions, turnId, emit } = session
    const requestId = `permission_${randomUUID()}`
    const options = [
      { id: "allow_once", kind: "allow_once", label: "Allow once" },
      { id: "reject_once", kind: "reject_once", label: "Reject once" },
    ]
    if (computer && !granted)
      options.push({
        id: "allow_engine",
        kind: "allow_always",
        label: computerGrantLabel,
      })
    return new Promise((resolve) => {
      const cancel = () => {
        if (!permissions.delete(requestId)) return
        resolve(false)
        emit({
          type: "permission.resolved",
          requestId,
          turnId,
          optionId: "reject_once",
        })
      }
      signal.addEventListener("abort", cancel, { once: true })
      permissions.set(requestId, {
        turnId,
        options: new Set(options.map((option) => option.id)),
        resolve: (optionId) => {
          signal.removeEventListener("abort", cancel)
          if (!signal.aborted && optionId === "allow_engine" && computer)
            this.#computerEpoch = computer.epoch
          resolve(
            !signal.aborted &&
              (optionId === "allow_once" || optionId === "allow_engine"),
          )
        },
      })
      emit({
        type: "permission.requested",
        turnId,
        requestId,
        options,
        description: subject,
      })
    })
  }
}
