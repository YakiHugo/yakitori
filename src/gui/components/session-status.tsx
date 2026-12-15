import { CircleAlert, CirclePause } from "lucide-react"
import type { ReactNode } from "react"
import type { WorkbenchSession } from "../../protocol/workbench.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import {
  hasUnreadReply,
  type SessionReadMark,
  sessionReadKey,
  useSessionReadStore,
} from "../store/session-read-store.ts"
import { ActivitySpinner } from "./activity-spinner.tsx"

export function unreadSessionEntries(
  session: WorkbenchSession,
  readSeqs: Readonly<Record<string, number>>,
  apiBase: string,
): SessionReadMark[] {
  const external = "engineId" in session
  const entries = [
    external ? { ...session, rolloutId: session.id } : session,
    ...(session.sideChats ?? []),
  ]
  const unread: SessionReadMark[] = []
  for (const entry of entries) {
    if (
      entry.latestCompletionSeq !== undefined &&
      hasUnreadReply(readSeqs, apiBase, entry)
    ) {
      unread.push({
        sessionId: entry.id,
        rolloutId: entry.rolloutId,
        completionSeq: entry.latestCompletionSeq,
      })
    }
  }
  return unread
}

function unseenFailureState(
  session: WorkbenchSession,
  readSeqs: Readonly<Record<string, number>>,
  apiBase: string,
): Readonly<{ failed: boolean; marks: SessionReadMark[] }> {
  let failed = false
  const marks: SessionReadMark[] = []
  if (session.status === "failed") {
    if ("engineId" in session) {
      failed = true
    } else {
      const readSeq =
        readSeqs[sessionReadKey(apiBase, session.id, session.rolloutId)] ?? 0
      if (session.seq > readSeq) {
        failed = true
        marks.push({
          sessionId: session.id,
          rolloutId: session.rolloutId,
          completionSeq: session.seq,
        })
      }
    }
  }
  for (const side of session.sideChats ?? []) {
    if (side.lastTurnStatus !== "failed") continue
    if (side.latestFailureSeq === undefined) {
      failed = true
      continue
    }
    const readSeq =
      readSeqs[sessionReadKey(apiBase, side.id, side.rolloutId)] ?? 0
    if (side.latestFailureSeq > readSeq) {
      failed = true
      marks.push({
        sessionId: side.id,
        rolloutId: side.rolloutId,
        completionSeq: side.latestFailureSeq,
      })
    }
  }
  return { failed, marks }
}

export function attentionReadEntries(
  session: WorkbenchSession,
  readSeqs: Readonly<Record<string, number>>,
  apiBase: string,
): SessionReadMark[] {
  return [
    ...unreadSessionEntries(session, readSeqs, apiBase),
    ...unseenFailureState(session, readSeqs, apiBase).marks,
  ]
}

export function sessionActivityFlags(
  session: WorkbenchSession,
  readSeqs: Readonly<Record<string, number>> = {},
  apiBase = "",
): Readonly<{
  waiting: boolean
  working: boolean
  background: boolean
  failed: boolean
}> {
  const children = session.sideChats ?? []
  const activity = "engineId" in session ? session.activity : undefined
  return {
    waiting:
      session.status === "waiting" || activity?.status === "waiting_approval",
    working:
      session.active === true ||
      session.status === "working" ||
      activity?.status === "running" ||
      children.some((side) => side.running),
    background: activity?.status === "background",
    failed: unseenFailureState(session, readSeqs, apiBase).failed,
  }
}

function resolveSessionStatus(
  session: WorkbenchSession,
  readSeqs: Readonly<Record<string, number>>,
  apiBase: string,
) {
  const flags = sessionActivityFlags(session, readSeqs, apiBase)
  if (flags.waiting) return "waiting"
  if (flags.working) return "working"
  if (flags.background) return "background"
  if (flags.failed) return "failed"
  return unreadSessionEntries(session, readSeqs, apiBase).length > 0
    ? "unread"
    : "idle"
}

export function UnreadDot() {
  const { t } = useTranslation()
  const label = t("Unread result")
  return (
    <span
      className="session-unread-dot"
      role="status"
      aria-label={label}
      title={label}
    />
  )
}

export function SessionStatus({
  session,
  idleIcon,
}: Readonly<{ session: WorkbenchSession; idleIcon?: ReactNode }>) {
  const { t } = useTranslation()
  const apiBase = useSessionStore((state) => state.apiBase)
  const external = "engineId" in session
  const status = useSessionReadStore(({ readSeqs }) =>
    resolveSessionStatus(session, readSeqs, apiBase),
  )
  const showIdleIcon = status === "idle" && idleIcon !== undefined
  const label = {
    working: t("Working"),
    waiting: t(external ? "Waiting for approval" : "Waiting for you"),
    background: t("Running in background"),
    failed: t("Failed"),
    unread: undefined,
    idle: undefined,
  }[status]
  return (
    <span
      className="session-status"
      data-status={status}
      data-idle-fallback={showIdleIcon ? "true" : undefined}
      aria-hidden={status === "idle" ? true : undefined}
      title={label}
    >
      {(status === "working" || status === "background") && (
        <ActivitySpinner {...(label ? { label } : {})} />
      )}
      {status === "unread" && <UnreadDot />}
      {(status === "waiting" || status === "failed") && (
        <span role="status" aria-label={label}>
          {status === "waiting" ? (
            <CirclePause size={13} aria-hidden />
          ) : (
            <CircleAlert size={13} aria-hidden />
          )}
        </span>
      )}
      {showIdleIcon && idleIcon}
    </span>
  )
}
