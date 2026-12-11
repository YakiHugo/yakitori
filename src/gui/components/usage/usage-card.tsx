import { Info, type LucideIcon } from "lucide-react"
import { useId, type ReactNode } from "react"
import { useTranslation } from "../../i18n/use-translation.ts"
import { Tooltip, TooltipContent, TooltipTrigger } from "../ui/tooltip.tsx"

export function UsageCard({
  title,
  icon: Icon,
  badge,
  help,
  size = "wide",
  children,
}: Readonly<{
  title: string
  icon: LucideIcon
  badge?: string
  help: string
  size?: "wide" | "side" | "full"
  children: ReactNode
}>) {
  const id = useId()
  const { t } = useTranslation()
  return (
    <section className={`usage-card usage-${size}`} aria-labelledby={id}>
      <header className="usage-card-heading">
        <Icon size={16} aria-hidden="true" />
        <h3 id={id}>{title}</h3>
        {badge && <span className="usage-badge">{badge}</span>}
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              className="usage-info"
              aria-label={t("About {0}", title)}
            >
              <Info size={14} aria-hidden="true" />
            </button>
          </TooltipTrigger>
          <TooltipContent className="usage-help" sideOffset={5}>
            {help}
          </TooltipContent>
        </Tooltip>
      </header>
      {children}
    </section>
  )
}
