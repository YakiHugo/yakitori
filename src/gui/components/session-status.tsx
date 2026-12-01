import { CircleAlert, CirclePause } from "lucide-react"
import type { ApiSessionSummary } from "../../protocol/application.ts"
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
}: Readonly<{
  session: Pick<
    ApiSessionSummary,
    | "id"
    | "rolloutId"
    | "status"
    | "active"
    | "sideChats"
    | "latestCompletionSeq"
  >
}>) {
  const apiBase = useSessionStore((state) => state.apiBase)
  const status = useSessionReadStore(({ readSeqs }) => {
    const children = session.sideChats ?? []
    if (session.status === "waiting") return "waiting"
    if (
      session.active ||
      session.status === "working" ||
      children.some((side) => side.running)
    )
      return "working"
    if (
      session.status === "failed" ||
      children.some((side) => side.lastTurnStatus === "failed")
    )
      return "failed"
    const unread = [session, ...children].some((entry) =>
      hasUnreadReply(readSeqs, apiBase, entry),
    )
    return unread ? "unread" : "idle"
  })
  const label = {
    working: "Working",
    waiting: "Waiting for you",
    failed: "Failed",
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
      {status === "working" && <ActivitySpinner />}
      {status === "unread" && <UnreadDot />}
      {(status === "waiting" || status === "failed") && (
        <span
          role="status"
          aria-label={label}
          className="flex items-center justify-center"
        >
          {status === "waiting" && <CirclePause size={14} aria-hidden="true" />}
          {status === "failed" && <CircleAlert size={14} aria-hidden="true" />}
        </span>
      )}
    </span>
  )
}
