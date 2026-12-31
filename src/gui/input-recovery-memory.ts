import type { ModelSelection } from "../protocol/events.ts"
import { createRequestId } from "../protocol/request-id.ts"
import type { InputContent } from "../protocol/user-input.ts"

export type AdmissionDraft = Readonly<{
  apiBase: string
  sessionId: string
  sideTabId?: string
  content: InputContent
  modelSelection?: ModelSelection
  supersedesRequestId?: string
}>

export type PendingAdmission = AdmissionDraft &
  Readonly<{ requestId: string; restored: boolean; noticeDismissed?: boolean }>

export type StoredSteer = Readonly<{
  requestId: string
  turnId: string
  content: InputContent
  restored: boolean
  noticeDismissed?: boolean
}>

export type InputRecoveryMemory = {
  reserveAdmission(draft: AdmissionDraft): PendingAdmission
  acknowledgeAdmission(admission: PendingAdmission): void
  markAdmissionRestored(admission: PendingAdmission): void
  readAdmissionByRequestId(
    apiBase: string,
    sessionId: string,
    requestId: string,
  ): PendingAdmission | undefined
  listAdmissionsForApiBase(apiBase: string): PendingAdmission[]
  pendingAttachments(apiBase: string): InputContent["attachments"]
  listAdmissionsForSession(
    apiBase: string,
    sessionId: string,
  ): PendingAdmission[]
  readSteers(apiBase: string, sessionId: string): readonly StoredSteer[]
  reserveSteer(apiBase: string, sessionId: string, steer: StoredSteer): void
  updateSteers(
    apiBase: string,
    sessionId: string,
    update: (pending: readonly StoredSteer[]) => readonly StoredSteer[],
  ): void
  dismissNotices(apiBase: string, sessionId: string): void
  clear(): void
}

// Submissions survive navigation and reconnects for this renderer's lifetime.
// Copies at the boundary keep later composer edits out of the submitted intent.
export function createInputRecoveryMemory(
  generateRequestId: () => string = createRequestId,
): InputRecoveryMemory {
  const admissions = new Map<string, PendingAdmission>()
  const steers = new Map<string, Map<string, readonly StoredSteer[]>>()

  const pending = (apiBase: string) => {
    const normalizedApiBase = normalizeApiBase(apiBase)
    return [...admissions.values()]
      .filter((admission) => admission.apiBase === normalizedApiBase)
  }
  // Side tabs own their retries. Their uploads still need the same protection
  // as main-chat uploads while the admission is unresolved.
  const listAdmissionsForApiBase = (apiBase: string): PendingAdmission[] =>
    pending(apiBase)
      .filter((admission) => admission.sideTabId === undefined)
      .map((admission) => structuredClone(admission))
  const listAdmissionsForSession = (
    apiBase: string,
    sessionId: string,
  ): PendingAdmission[] =>
    listAdmissionsForApiBase(apiBase).filter(
      (admission) => admission.sessionId === sessionId,
    )
  const readSteers = (
    apiBase: string,
    sessionId: string,
  ): readonly StoredSteer[] =>
    structuredClone(steers.get(normalizeApiBase(apiBase))?.get(sessionId) ?? [])
  const updateSteers = (
    apiBase: string,
    sessionId: string,
    update: (pending: readonly StoredSteer[]) => readonly StoredSteer[],
  ): void => {
    const normalizedApiBase = normalizeApiBase(apiBase)
    const next = structuredClone(update(readSteers(apiBase, sessionId)))
    const sessions =
      steers.get(normalizedApiBase) ?? new Map<string, readonly StoredSteer[]>()
    if (next.length > 0) {
      sessions.set(sessionId, next)
      steers.set(normalizedApiBase, sessions)
    } else {
      sessions.delete(sessionId)
      if (sessions.size === 0) steers.delete(normalizedApiBase)
    }
  }

  return {
    reserveAdmission(draft: AdmissionDraft): PendingAdmission {
      const snapshot = structuredClone({
        ...draft,
        apiBase: normalizeApiBase(draft.apiBase),
      })
      const admission = {
        ...snapshot,
        requestId: generateRequestId(),
        restored: false,
      }
      admissions.set(admission.requestId, admission)
      return structuredClone(admission)
    },
    acknowledgeAdmission(admission: PendingAdmission): void {
      admissions.delete(admission.requestId)
    },
    markAdmissionRestored(admission: PendingAdmission): void {
      const current = admissions.get(admission.requestId)
      if (current)
        admissions.set(current.requestId, { ...current, restored: true })
    },
    readAdmissionByRequestId(
      apiBase: string,
      sessionId: string,
      requestId: string,
    ): PendingAdmission | undefined {
      return listAdmissionsForSession(apiBase, sessionId).find(
        (admission) => admission.requestId === requestId,
      )
    },
    listAdmissionsForApiBase,
    pendingAttachments(apiBase) {
      return pending(apiBase).flatMap((admission) => admission.content.attachments)
    },
    listAdmissionsForSession,
    readSteers,
    reserveSteer(apiBase: string, sessionId: string, steer: StoredSteer): void {
      updateSteers(apiBase, sessionId, (pending) => [...pending, steer])
    },
    updateSteers,
    dismissNotices(apiBase: string, sessionId: string): void {
      for (const admission of listAdmissionsForSession(apiBase, sessionId)) {
        if (admission.restored)
          admissions.set(admission.requestId, {
            ...admission,
            noticeDismissed: true,
          })
      }
      updateSteers(apiBase, sessionId, (pending) =>
        pending.map((steer) =>
          steer.restored ? { ...steer, noticeDismissed: true } : steer,
        ),
      )
    },
    clear(): void {
      admissions.clear()
      steers.clear()
    },
  }
}

export const inputRecoveryMemory = createInputRecoveryMemory()

function normalizeApiBase(value: string): string {
  const url = new URL(value)
  url.hash = ""
  url.search = ""
  if (!url.pathname.endsWith("/")) url.pathname = `${url.pathname}/`
  return url.toString()
}

export const UNCONFIRMED_INPUT_NOTICE = Symbol("unconfirmed-input")
