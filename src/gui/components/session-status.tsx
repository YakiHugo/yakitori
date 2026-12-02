import { CircleAlert, CirclePause } from "lucide-react"
import type { WorkbenchSession } from "../../protocol/workbench.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import {
  hasUnreadReply,
  useSessionReadStore,
} from "../store/session-read-store.ts"
import { ActivitySpinner } from "./activity-spinner.tsx"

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
}: Readonly<{ session: WorkbenchSession }>) {
  const { t } = useTranslation()
  const apiBase = useSessionStore((state) => state.apiBase)
  const external = "engineId" in session
  const status = useSessionReadStore(({ readSeqs }) => {
    const children = session.sideChats ?? []
    const activity = external ? session.activity : undefined
    if (session.status === "waiting" || activity?.status === "waiting_approval")
      return "waiting"
    if (
      session.active ||
      session.status === "working" ||
      activity?.status === "running" ||
      children.some((side) => side.running)
    )
      return "working"
    if (activity?.status === "background") return "background"
    if (
      session.status === "failed" ||
      children.some((side) => side.lastTurnStatus === "failed")
    )
      return "failed"
    const unread = [
      external ? { ...session, rolloutId: session.id } : session,
      ...children,
    ].some((entry) => hasUnreadReply(readSeqs, apiBase, entry))
    return unread ? "unread" : "idle"
  })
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
      className="sidebar-session-status"
      data-status={status}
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
    </span>
  )
}
