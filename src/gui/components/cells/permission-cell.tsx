import { ChevronRight, ShieldAlert } from "lucide-react"
import type { ExecutionEntry } from "../../execution-view.ts"
import { useTranslation } from "../../i18n/use-translation.ts"
import { permissionPresentation } from "../../permission-presentation.ts"
import { ApprovalTarget } from "../approval-prompt.tsx"
import { Badge } from "../ui/badge.tsx"

export function PermissionCell({
  entry,
}: {
  readonly entry: Extract<ExecutionEntry, { kind: "permission" }>
}) {
  const { t } = useTranslation()
  const { title } = permissionPresentation(entry.action, t)
  const behavior =
    entry.behavior === "allow" || entry.behavior === "deny"
      ? t(entry.behavior)
      : entry.behavior
  const heading = (
    <>
      <ShieldAlert className="size-4 shrink-0" />
      <span className="font-medium text-foreground">
        {t("Permission · {0}", title)}
      </span>
      <Badge variant={entry.state === "requested" ? "outline" : "secondary"}>
        {entry.state === "requested"
          ? t("awaiting approval")
          : entry.state === "resolving"
            ? `${behavior ?? t("resolving")}…`
            : (behavior ?? t("resolved"))}
      </Badge>
    </>
  )
  return (
    <div className="min-w-0 rounded-md border border-dashed px-3 py-2 text-detail wrap-anywhere">
      {entry.subject !== undefined || entry.workingDirectory !== undefined ? (
        <details className="group/permission space-y-1">
          <summary className="flex cursor-pointer flex-wrap items-center gap-2">
            {heading}
            <ChevronRight className="ml-auto size-4 group-open/permission:rotate-90" />
          </summary>
          <ApprovalTarget entry={entry} />
        </details>
      ) : (
        <div className="flex flex-wrap items-center gap-2">{heading}</div>
      )}
    </div>
  )
}
