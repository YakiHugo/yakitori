import { ChevronRight, Files, GitBranch, LoaderCircle } from "lucide-react"
import { useMemo } from "react"
import type { WorkspaceGitStats } from "../../protocol/workspace.ts"
import { useWorkspaceGitStatus } from "../hooks/use-workspace-git-status.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { useWorkspaceStore } from "../store/workspace-store.ts"
import { spinActivityIcon } from "./activity-motion.ts"
import { ChangeStats } from "./workspace-change-summary.tsx"

export function WorkspaceGitSummary({
  cwd,
  apiBase,
  workspaceLabel,
  defaultBranch,
  onClose,
}: Readonly<{
  cwd: string
  apiBase: string
  workspaceLabel: string
  defaultBranch: string | undefined
  onClose(): void
}>) {
  const { t } = useTranslation()
  const { status, loading, error, refresh } = useWorkspaceGitStatus({ cwd, apiBase })
  const isNonGit = status?.repository === false
  const Icon = isNonGit ? Files : GitBranch
  const branch = status?.repository ? status.branch : !status ? defaultBranch : undefined
  const count = status?.repository ? status.entries.length : 0
  const totals = useMemo(() => {
    if (!status?.repository) return undefined
    let total: WorkspaceGitStats | undefined
    for (const entry of status.entries) {
      for (const stats of [entry.stagedStats, entry.unstagedStats]) {
        if (!stats) continue
        total = {
          additions: (total?.additions ?? 0) + stats.additions,
          deletions: (total?.deletions ?? 0) + stats.deletions,
          binary: Boolean(total?.binary || stats.binary),
        }
      }
    }
    return total
  }, [status])
  return (
    <>
      <div className="session-summary-group-head">
        <h3>{isNonGit ? t("Workspace") : t("Changes")}</h3>
      </div>
      <button
        type="button"
        className="session-summary-row"
        aria-label={isNonGit ? t("Open project files") : t("Changes")}
        title={cwd}
        onClick={() => {
          onClose()
          useWorkspaceStore.getState().addTab(isNonGit ? "files" : "changes")
        }}
      >
        <Icon size={14} className="session-summary-row-icon" aria-hidden="true" />
        <span className="session-summary-row-label">
          <span className="session-summary-row-primary">{workspaceLabel}</span>
          {branch && <span className="session-summary-row-muted"> · {branch}</span>}
        </span>
        {isNonGit ? (
          <ChevronRight size={13} className="session-summary-row-icon" aria-hidden="true" />
        ) : loading && !status ? (
          <span
            role="status"
            className="session-summary-row-trail"
            aria-label={t("Loading changes…")}
          >
            <LoaderCircle ref={spinActivityIcon} size={12} aria-hidden="true" />
          </span>
        ) : totals ? (
          <ChangeStats stats={totals} />
        ) : count > 0 ? (
          <span className="session-summary-row-trail">
            {t(count === 1 ? "{0} file" : "{0} files", count)}
          </span>
        ) : null}
      </button>
      {error && (
        <div className="session-summary-error">
          <p role="alert">{error}</p>
          <button type="button" onClick={refresh}>{t("Retry")}</button>
        </div>
      )}
    </>
  )
}
