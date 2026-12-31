import { ChevronRight, Shield } from "lucide-react"
import { destructiveMcpToolReason } from "../../../protocol/permissions.ts"
import type { ExecutionEntry } from "../../../shared/execution-view.ts"
import { useTranslation } from "../../i18n/use-translation.ts"
import { permissionPresentation } from "../../permission-presentation.ts"
import { approvalOptionLabel, ApprovalTarget } from "../approval-prompt.tsx"

export function PermissionCell({
  entry,
}: {
  readonly entry: Extract<ExecutionEntry, { kind: "permission" }>
}) {
  const { t } = useTranslation()
  const { title } = permissionPresentation(entry.action, t)
  let status = t("resolved")
  if (entry.state === "requested") status = t("awaiting approval")
  else if (entry.state === "resolving") status = `${t("resolving")}…`
  else if (entry.behaviorLabel)
    status = t("Selected “{0}”", approvalOptionLabel(entry.behaviorLabel, t))
  else if (entry.behavior === "allow") status = t("Allowed once")
  else if (entry.behavior === "deny") status = t("Denied")
  else if (entry.behavior === "timeout") status = t("timed out")
  else if (entry.behavior === "aborted") status = t("Cancelled")
  const reason = entry.state === "resolved" ? entry.reason : undefined
  const expandable =
    entry.subject !== undefined ||
    entry.workingDirectory !== undefined ||
    reason !== undefined
  const heading = (
    <>
      <Shield aria-hidden="true" className="size-3.5 shrink-0" />
      <span className={expandable ? "truncate" : undefined} title={title}>
        {t("Permission · {0}", title)}
      </span>
      <span className="min-w-0">{status}</span>
    </>
  )
  return (
    <div className="min-w-0 py-1 text-detail wrap-anywhere text-muted-foreground">
      {expandable ? (
        <details className="group/permission space-y-2">
          <summary className="flex cursor-pointer items-center gap-2 hover:text-foreground">
            {heading}
            <ChevronRight
              aria-hidden="true"
              className="size-3.5 shrink-0 group-open/permission:rotate-90"
            />
          </summary>
          <div className="ml-1.5 space-y-2 border-l pl-3 text-foreground">
            <ApprovalTarget entry={entry} />
            {reason && (
              <p className="whitespace-pre-wrap text-muted-foreground">
                {reason === destructiveMcpToolReason
                  ? t(destructiveMcpToolReason)
                  : reason}
              </p>
            )}
          </div>
        </details>
      ) : (
        <div className="flex flex-wrap items-center gap-2">{heading}</div>
      )}
    </div>
  )
}
