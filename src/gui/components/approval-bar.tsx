import { destructiveMcpToolReason } from "../../protocol/permissions.ts"
import type { ExecutionEntry } from "../../shared/execution-view.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { permissionPresentation } from "../permission-presentation.ts"
import { ApprovalPrompt, ApprovalTarget } from "./approval-prompt.tsx"

export function ApprovalRequests({
  owner,
  pending,
  isResolving,
  onResolve,
}: Readonly<{
  owner: string
  pending: readonly Pick<
    Extract<ExecutionEntry, { kind: "permission" }>,
    | "permissionRequestId"
    | "turnId"
    | "action"
    | "subject"
    | "workingDirectory"
    | "reason"
  >[]
  isResolving(id: string): boolean
  onResolve(turnId: string, id: string, behavior: "allow" | "deny"): void
}>) {
  const { t } = useTranslation()
  if (pending.length === 0) return null

  return (
    <div className="approval-requests">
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
            title={
              entry.action === "command_execution"
                ? t("Run this command?")
                : t("Permission · {0}", title)
            }
            owner={owner}
            resolving={busy}
            options={[
              { id: "deny" as const, label: t("Deny"), kind: "reject_once" },
              { id: "allow" as const, label: t("Allow"), kind: "allow_once" },
            ]}
            onChoose={(behavior) =>
              onResolve(entry.turnId, entry.permissionRequestId, behavior)
            }
          >
            <ApprovalTarget entry={entry} />
            {reason !== undefined && (
              <p className="whitespace-pre-wrap text-detail text-muted-foreground">
                {reason}
              </p>
            )}
          </ApprovalPrompt>
        )
      })}
    </div>
  )
}
