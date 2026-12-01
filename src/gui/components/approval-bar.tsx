import { destructiveMcpToolReason } from "../../protocol/permissions.ts"
import type { ExecutionEntry } from "../execution-view.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { permissionPresentation } from "../permission-presentation.ts"
import { useExecutionView, useSessionStore } from "../store/renderer-stores.ts"
import { ApprovalPrompt } from "./approval-prompt.tsx"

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
    <div>
      {pending.map((entry) => {
        const busy = isResolving(entry.permissionRequestId)
        const { title, defaultReason } = permissionPresentation(entry.action, t)
        const reason =
          entry.reason === destructiveMcpToolReason
            ? t(destructiveMcpToolReason)
            : (entry.reason ?? defaultReason)
        return (
          <ApprovalPrompt
            key={entry.permissionRequestId}
            label={
              entry.subject === undefined
                ? t("Permission · {0}", title)
                : t("Permission · {0}: {1}", title, entry.subject)
            }
            title={t("Permission · {0}", title)}
            resolving={busy}
            options={[
              { id: "allow" as const, label: t("Allow") },
              { id: "deny" as const, label: t("Deny"), secondary: true },
            ]}
            onChoose={(behavior) =>
              onResolve(entry.turnId, entry.permissionRequestId, behavior)
            }
          >
            {entry.subject !== undefined && (
              <p className="truncate text-xs text-muted-foreground">
                {entry.subject}
              </p>
            )}
            {reason !== undefined && (
              <p className="text-xs text-muted-foreground">{reason}</p>
            )}
          </ApprovalPrompt>
        )
      })}
    </div>
  )
}
