import { ChevronDown, Table2 } from "lucide-react"
import type { Ref } from "react"
import type { UsageMetrics } from "../../../protocol/usage.ts"
import { useTranslation } from "../../i18n/use-translation.ts"
import { usageFormat } from "../../usage-format.ts"
import { totalTokens, type UsageView } from "../../usage-view.ts"

const labels = {
  models: "Models",
  agents: "Agents",
  projects: "Projects",
  days: "Days",
  sessions: "Top sessions",
} as const
export type UsageDetail = keyof typeof labels

export function UsageDetails({
  view,
  selectedProject,
  projectHeader,
  tab,
  onTab,
  open,
  onOpenChange,
  onDay,
}: Readonly<{
  view: UsageView
  selectedProject: string | undefined
  projectHeader: Ref<HTMLTableCellElement>
  tab: UsageDetail
  onTab: (value: UsageDetail) => void
  open: boolean
  onOpenChange: (open: boolean) => void
  onDay: (value: string) => void
}>) {
  const { t } = useTranslation()
  return (
    <details
      className="usage-details"
      open={open}
      onToggle={(event) => onOpenChange(event.currentTarget.open)}
    >
      <summary>
        <Table2 size={16} aria-hidden="true" />
        {t("Detailed breakdown")}
        <ChevronDown size={16} aria-hidden="true" />
      </summary>
      {open && (
        <>
          <fieldset
            className="usage-segment"
            aria-label={t("Breakdown dimension")}
          >
            {(Object.keys(labels) as UsageDetail[]).map((key) => (
              <button
                type="button"
                key={key}
                aria-pressed={tab === key}
                onClick={() => onTab(key)}
              >
                {t(labels[key])}
              </button>
            ))}
          </fieldset>
          <DetailTable
            view={view}
            tab={tab}
            selectedProject={selectedProject}
            projectHeader={projectHeader}
            onDay={onDay}
          />
        </>
      )}
    </details>
  )
}

function DetailTable({
  view,
  tab,
  selectedProject,
  projectHeader,
  onDay,
}: Readonly<{
  view: UsageView
  tab: UsageDetail
  selectedProject: string | undefined
  projectHeader: Ref<HTMLTableCellElement>
  onDay: (value: string) => void
}>) {
  const { locale, t } = useTranslation()
  const f = usageFormat(locale)
  type Row = {
    key: string
    label: string
    subtitle?: string
    data: UsageMetrics
    sessions?: number
  }
  let rows: Row[]
  if (tab === "models")
    rows = view.models.map((data) => ({
      data,
      key: data.key,
      label: data.model,
      subtitle: data.provider,
      sessions: data.sessions,
    }))
  else if (tab === "agents")
    rows = view.agents.map((data) => ({
      data,
      key: data.source,
      label: data.label,
      sessions: data.sessions,
    }))
  else if (tab === "projects")
    rows = view.projects.map((data) => ({
      data,
      key: data.key,
      label: data.name,
      subtitle: data.path ?? data.key,
      sessions: data.sessions,
    }))
  else if (tab === "days")
    rows = view.days.toReversed().map((data) => ({
      data,
      key: data.date,
      label: f.date(data.date),
      sessions: data.sessions,
    }))
  else
    rows = view.sessions.map((data) => ({
      data,
      key: JSON.stringify([data.source, data.sessionId]),
      label: data.title || data.sessionId,
      subtitle: [
        view.included.get(data.source) ?? data.source,
        data.projectName,
      ]
        .filter(Boolean)
        .join(" · "),
    }))
  if (!rows.length)
    return (
      <p className="usage-muted">{t("No recorded usage in this period.")}</p>
    )
  return (
    <div className="usage-table-scroll">
      <table aria-label={t(labels[tab])}>
        <thead>
          <tr>
            <th scope="col">{t(labels[tab])}</th>
            {tab !== "sessions" && <th scope="col">{t("Sessions")}</th>}
            {[
              t("Messages"),
              t("Turns"),
              t("Input"),
              t("Cache read"),
              t("Cache write"),
              t("Output"),
              t("Total tokens"),
              t("Est. cost"),
            ].map((label) => (
              <th scope="col" key={label}>
                {label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(({ key, label, subtitle, data, sessions }) => {
            const selected = tab === "projects" && selectedProject === key
            return (
              <tr key={key} aria-current={selected || undefined}>
                <th
                  scope="row"
                  ref={selected ? projectHeader : undefined}
                  tabIndex={selected ? -1 : undefined}
                >
                  {tab === "days" ? (
                    <button type="button" onClick={() => onDay(key)}>
                      {label}
                    </button>
                  ) : (
                    label
                  )}
                  {subtitle && <small title={subtitle}>{subtitle}</small>}
                </th>
                {sessions !== undefined && <td>{f.exact(sessions)}</td>}
                <td>{f.exact(data.messages)}</td>
                <td>{f.exact(data.turns)}</td>
                <td>{f.exact(data.inputTokens)}</td>
                <td>{f.exact(data.cacheReadInputTokens)}</td>
                <td>{f.exact(data.cacheWriteInputTokens)}</td>
                <td>{f.exact(data.outputTokens)}</td>
                <td>{f.exact(totalTokens(data))}</td>
                <td>{f.cost(data)}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
