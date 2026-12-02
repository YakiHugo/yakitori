import {
  ArrowLeft,
  Bell,
  ChartColumn,
  CircleUserRound,
  Cpu,
  Layers,
  Monitor,
  Plug,
  Server,
} from "lucide-react"
import { useEffect } from "react"
import type { Message } from "../i18n/messages.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { useUiOverlayStore } from "../store/renderer-stores.ts"
import type { SettingsSection } from "../store/ui-overlay-store.ts"
import { EngineSettings } from "./engine-settings.tsx"
import { McpSettings } from "./mcp-settings.tsx"
import { ProviderSettings } from "./provider-settings.tsx"
import { RuntimeSettings } from "./runtime-settings.tsx"
import {
  GeneralSettingsSection,
  NotificationSettingsSection,
} from "./settings-panel.tsx"
import { SubscriptionsSection } from "./subscription-panel.tsx"
import { UsageSection } from "./usage-section.tsx"

const sections = [
  { id: "general", label: "General", icon: Monitor },
  { id: "runtime", label: "Runtime", icon: Cpu },
  { id: "engines", label: "Engines", icon: Layers },
  { id: "notifications", label: "Notifications", icon: Bell },
  { id: "providers", label: "Providers", icon: Server },
  { id: "subscriptions", label: "Subscriptions", icon: CircleUserRound },
  { id: "mcp", label: "MCP servers", icon: Plug },
  { id: "usage", label: "Usage", icon: ChartColumn },
] as const satisfies readonly Readonly<{
  id: SettingsSection
  label: string
  icon: typeof Monitor
}>[]

const sectionAria: Record<SettingsSection, Message> = {
  general: "General settings",
  runtime: "Runtime settings",
  engines: "Engine settings",
  notifications: "Notification settings",
  providers: "Provider settings",
  subscriptions: "Subscription settings",
  mcp: "MCP server settings",
  usage: "Usage dashboard",
}

export function SettingsPage() {
  const { t } = useTranslation()
  const section =
    useUiOverlayStore((state) => state.settingsSection) ?? "general"
  const openSettings = useUiOverlayStore((state) => state.openSettings)
  const closeSettings = useUiOverlayStore((state) => state.closeSettings)

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.key !== "Escape" || event.isComposing)
        return
      if (document.querySelector("dialog[open], [popover]:popover-open")) return
      closeSettings()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [closeSettings])

  return (
    <div className="settings-page">
      <aside className="settings-sidebar" aria-label={t("Settings navigation")}>
        <button
          type="button"
          className="settings-back"
          aria-label={t("Back to app")}
          title={t("Back to app (Esc)")}
          onClick={closeSettings}
        >
          <ArrowLeft size={16} />
          <span>{t("Back to app")}</span>
        </button>
        <div className="settings-nav-group">
          <nav aria-label={t("Settings sections")} className="settings-nav">
            {sections.map(({ id, label, icon: Icon }) => (
              <button
                type="button"
                key={id}
                aria-current={section === id ? "page" : undefined}
                onClick={() => openSettings(id)}
              >
                <Icon size={16} />
                <span>{t(label)}</span>
              </button>
            ))}
          </nav>
        </div>
      </aside>
      <main
        className={`settings-page-body${section === "providers" ? " settings-provider-body" : ""}`}
      >
        {section === "providers" ? (
          <ProviderSettings />
        ) : (
          <section
            className="settings-content"
            aria-label={t(sectionAria[section])}
          >
            <div className="settings-content-inner">
              {section === "general" ? (
                <GeneralSettingsSection />
              ) : section === "runtime" ? (
                <RuntimeSettings />
              ) : section === "engines" ? (
                <EngineSettings />
              ) : section === "notifications" ? (
                <NotificationSettingsSection />
              ) : section === "subscriptions" ? (
                <SubscriptionsSection />
              ) : section === "mcp" ? (
                <McpSettings />
              ) : (
                <UsageSection />
              )}
            </div>
          </section>
        )}
      </main>
    </div>
  )
}
