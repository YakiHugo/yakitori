import {
  Activity,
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
import { useEffect, useLayoutEffect, useRef } from "react"
import type { Message } from "../i18n/messages.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { isUnmodifiedEscape } from "../lib/escape-key.ts"
import { useUiOverlayStore } from "../store/renderer-stores.ts"
import type { SettingsSection } from "../store/ui-overlay-store.ts"
import { ConfigFileButton } from "./config-file-button.tsx"
import { EngineSettings } from "./engine-settings.tsx"
import { McpSettings } from "./mcp-settings.tsx"
import { ProviderSettings } from "./provider-settings.tsx"
import { RpcTrafficSection } from "./rpc-traffic-section.tsx"
import { RuntimeSettings } from "./runtime-settings.tsx"
import {
  GeneralSettingsSection,
  NotificationSettingsSection,
} from "./settings-panel.tsx"
import { SubscriptionsSection } from "./subscription-panel.tsx"
import { UsageSection } from "./usage-section.tsx"

type SectionItem = Readonly<{
  id: SettingsSection
  label: Message
  icon: typeof Monitor
}>

type SectionGroup = Readonly<{
  label: Message
  items: readonly SectionItem[]
}>

const sectionGroups: readonly SectionGroup[] = [
  {
    label: "Preferences",
    items: [
      { id: "general", label: "General", icon: Monitor },
      { id: "notifications", label: "Notifications", icon: Bell },
    ],
  },
  {
    label: "Execution",
    items: [
      { id: "runtime", label: "Runtime", icon: Cpu },
      { id: "engines", label: "Engines", icon: Layers },
      { id: "mcp", label: "MCP servers", icon: Plug },
    ],
  },
  {
    label: "Accounts & usage",
    items: [
      { id: "providers", label: "Providers & accounts", icon: Server },
      { id: "subscriptions", label: "Subscriptions", icon: CircleUserRound },
      { id: "usage", label: "Usage", icon: ChartColumn },
    ],
  },
  {
    label: "Diagnostics",
    items: [{ id: "traffic", label: "RPC traffic", icon: Activity }],
  },
]

const sections = sectionGroups.flatMap((group) => group.items)

const sectionAria: Record<SettingsSection, Message> = {
  general: "General settings",
  runtime: "Runtime settings",
  engines: "Engine settings",
  notifications: "Notification settings",
  providers: "Provider settings",
  subscriptions: "Subscription settings",
  mcp: "MCP server settings",
  usage: "Usage dashboard",
  traffic: "RPC traffic dashboard",
}

export function SettingsPage() {
  const { t } = useTranslation()
  const section =
    useUiOverlayStore((state) => state.settingsSection) ?? "general"
  const openSettings = useUiOverlayStore((state) => state.openSettings)
  const closeSettings = useUiOverlayStore((state) => state.closeSettings)

  const nav = useRef<HTMLElement>(null)
  const current = sections.find(({ id }) => id === section)
  useLayoutEffect(() => {
    const strip = nav.current
    const selected = strip?.querySelector(`[data-section="${section}"]`)
    if (!strip || !selected) return
    const reveal = () =>
      selected.scrollIntoView?.({ block: "nearest", inline: "nearest" })
    reveal()
    const resize = new ResizeObserver(reveal)
    resize.observe(strip)
    return () => resize.disconnect()
  }, [section])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!isUnmodifiedEscape(event)) return
      if (
        document.querySelector(
          "dialog[open], [popover]:popover-open, [role=listbox]",
        )
      )
        return
      closeSettings()
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [closeSettings])

  return (
    <div className="settings-page">
      <aside className="settings-sidebar" aria-label={t("Settings navigation")}>
        <div className="settings-sidebar-header">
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
        </div>
        <div className="settings-nav-group">
          <nav
            ref={nav}
            aria-label={t("Settings sections")}
            className="settings-nav"
          >
            {sectionGroups.map((group) => (
              <div key={group.label} className="settings-nav-section">
                <div className="settings-nav-section-label">
                  {t(group.label)}
                </div>
                {group.items.map(({ id, label, icon: Icon }) => (
                  <button
                    type="button"
                    key={id}
                    data-section={id}
                    aria-current={section === id ? "page" : undefined}
                    onClick={() => openSettings(id)}
                  >
                    <Icon size={16} />
                    <span>{t(label)}</span>
                  </button>
                ))}
              </div>
            ))}
          </nav>
        </div>
      </aside>
      <main
        key={section}
        className={`settings-page-body${section === "providers" ? " settings-provider-body" : ""}`}
      >
        {section === "providers" ? (
          <ProviderSettings />
        ) : (
          <section
            className="settings-content"
            aria-label={t(sectionAria[section])}
          >
            <div className="settings-content-inner" data-section={section}>
              {section !== "usage" &&
                section !== "traffic" &&
                section !== "mcp" &&
                current &&
                (section === "general" || section === "runtime" ? (
                  <div className="mb-6 flex flex-wrap items-center justify-between gap-3">
                    <h2 className="settings-title">{t(current.label)}</h2>
                    <ConfigFileButton />
                  </div>
                ) : (
                  <h2 className="settings-title">{t(current.label)}</h2>
                ))}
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
              ) : section === "traffic" ? (
                <RpcTrafficSection />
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
