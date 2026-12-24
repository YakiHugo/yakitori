import type { WorkspaceGitStats } from "../../protocol/workspace.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import "./change-stats.css"

export function ChangeStats({
  stats,
}: Readonly<{
  stats?: WorkspaceGitStats | undefined
}>) {
  const { t } = useTranslation()
  if (!stats) return null
  return (
    <span className="workspace-change-stats">
      {stats.binary ? (
        <span className="workspace-change-binary">{t("Binary")}</span>
      ) : null}
      {!stats.binary || stats.additions > 0 || stats.deletions > 0 ? (
        <>
          <span className="workspace-change-additions">+{stats.additions}</span>
          <span className="workspace-change-deletions">−{stats.deletions}</span>
        </>
      ) : null}
    </span>
  )
}
