import { CircleAlert, CirclePause } from "lucide-react"
import type { WorkbenchSession } from "../../protocol/workbench.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { useSessionStore } from "../store/renderer-stores.ts"
import {
  sessionReadKey,
  useSessionReadStore,
} from "../store/session-read-store.ts"
import { ActivitySpinner } from "./activity-spinner.tsx"

export function SessionStatus({
  session,
}: Readonly<{ session: WorkbenchSession }>) {
  const { t } = useTranslation()
  const apiBase = useSessionStore((state) => state.apiBase)
  const readSeq = useSessionReadStore((state) =>
    "engineId" in session
      ? 0
      : (state.readSeqs[
          sessionReadKey(apiBase, session.id, session.rolloutId)
        ] ?? 0),
  )
  const status =
    "engineId" in session
      ? (
          {
            waiting_approval: "waiting",
            running: "working",
            background: "background",
            idle: "idle",
          } as const
        )[session.activity?.status ?? "idle"]
      : session.status === "waiting"
        ? "waiting"
        : session.active || session.status === "working"
          ? "working"
          : session.status === "failed"
            ? "failed"
            : (session.latestCompletionSeq ?? 0) > readSeq
              ? "unread"
              : "idle"
  const label =
    status === "idle"
      ? undefined
      : t(
          (
            {
              working: "Working",
              waiting:
                "engineId" in session
                  ? "Waiting for approval"
                  : "Waiting for you",
              background: "Running in background",
              failed: "Failed",
              unread: "Unread result",
            } as const
          )[status],
        )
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
      {status !== "idle" && status !== "working" && status !== "background" && (
        <span
          role="status"
          aria-label={label}
          className="flex items-center justify-center"
        >
          {status === "waiting" && <CirclePause size={14} aria-hidden="true" />}
          {status === "failed" && <CircleAlert size={14} aria-hidden="true" />}
          {status === "unread" && <span className="sidebar-unread-dot" />}
        </span>
      )}
    </span>
  )
}
