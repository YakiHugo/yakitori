import { CirclePause, CircleX, OctagonX, TriangleAlert } from "lucide-react"
import { windowInputReason } from "../../../protocol/turn-recovery.ts"
import type { ExecutionEntry } from "../../../shared/execution-view.ts"
import { useTranslation } from "../../i18n/use-translation.ts"
import { cn } from "../../lib/utils.ts"

const terminalLabels = {
  failed: "Turn failed",
  cancelled: "Turn cancelled",
  interrupted: "Turn interrupted",
  truncated: "Response truncated",
  refused: "Response refused",
} as const

export function TurnTerminalCell({
  entry,
}: {
  readonly entry: Extract<ExecutionEntry, { kind: "turn_terminal" }>
}) {
  const { t } = useTranslation()
  if (
    (entry.state === "interrupted" || entry.state === "cancelled") &&
    entry.message === windowInputReason
  )
    return (
      <div
        role="status"
        className="flex items-start gap-2 text-detail text-muted-foreground"
      >
        <CirclePause aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        <span>
          <span className="font-medium text-foreground">{t("Paused")}</span>
          {" · "}
          {t(
            "You used the target window. Say “continue” to check it again and resume.",
          )}
        </span>
      </div>
    )
  const Icon =
    entry.state === "failed"
      ? CircleX
      : entry.state === "cancelled"
        ? OctagonX
        : TriangleAlert
  return (
    <div
      className={cn(
        "flex items-center gap-2 text-detail",
        entry.state === "failed" ? "text-destructive" : "text-muted-foreground",
      )}
    >
      <Icon className="size-4 shrink-0" />
      <span>
        {t(terminalLabels[entry.state])} — {entry.message}
      </span>
    </div>
  )
}
