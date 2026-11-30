import { ShieldAlert } from "lucide-react"
import { destructiveMcpToolReason } from "../../protocol/permissions.ts"
import type { ExecutionEntry } from "../execution-view.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { permissionPresentation } from "../permission-presentation.ts"
import { useExecutionView, useSessionStore } from "../store/renderer-stores.ts"
import { Button } from "./ui/button.tsx"

export function ApprovalBar() {
  const view = useExecutionView()
  const inFlightActions = useSessionStore((state) => state.inFlightActions)
  const resolvePermission = useSessionStore((state) => state.resolvePermission)

  const pending = view.entries.filter(
    (entry): entry is Extract<ExecutionEntry, { kind: "permission" }> =>
      entry.kind === "permission" && entry.state === "requested",
  )
  return (
    <ApprovalRequests
      pending={pending}
      isResolving={(id) => inFlightActions.has(`permission:${id}`)}
      onResolve={(turnId, id, behavior) =>
        void resolvePermission(turnId, id, behavior)
      }
    />
  )
}

export function ApprovalRequests({
  pending,
  isResolving,
  onResolve,
}: Readonly<{
  pending: readonly Pick<
    Extract<ExecutionEntry, { kind: "permission" }>,
    "permissionRequestId" | "turnId" | "action" | "subject" | "reason"
  >[]
  isResolving(id: string): boolean
  onResolve(turnId: string, id: string, behavior: "allow" | "deny"): void
}>) {
  const { t } = useTranslation()
  if (pending.length === 0) return null

  return (
    <div className="space-y-2 border-t border-amber-200 bg-amber-50 px-4 py-2 dark:border-amber-900 dark:bg-amber-950/40">
      {pending.map((entry) => {
        const busy = isResolving(entry.permissionRequestId)
        const { title, defaultReason } = permissionPresentation(entry.action, t)
        const reason =
          entry.reason === destructiveMcpToolReason
            ? t(destructiveMcpToolReason)
            : (entry.reason ?? defaultReason)
        return (
          <fieldset
            key={entry.permissionRequestId}
            aria-label={
              entry.subject === undefined
                ? t("Permission · {0}", title)
                : t("Permission · {0}: {1}", title, entry.subject)
            }
            className="flex items-center gap-3"
          >
            <ShieldAlert className="size-4 shrink-0 text-amber-600" />
            <div className="min-w-0 flex-1">
              <p className="text-sm font-medium">
                {t("Permission · {0}", title)}
              </p>
              {entry.subject !== undefined && (
                <p className="truncate text-xs text-muted-foreground">
                  {entry.subject}
                </p>
              )}
              {reason !== undefined && (
                <p className="text-xs text-muted-foreground">{reason}</p>
              )}
            </div>
            <Button
              type="button"
              size="sm"
              disabled={busy}
              onClick={() =>
                onResolve(entry.turnId, entry.permissionRequestId, "allow")
              }
            >
              {t("Allow")}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                onResolve(entry.turnId, entry.permissionRequestId, "deny")
              }
            >
              {t("Deny")}
            </Button>
          </fieldset>
        )
      })}
    </div>
  )
}
