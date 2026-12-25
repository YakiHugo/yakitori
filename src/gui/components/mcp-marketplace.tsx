import { BookOpen, Check, GraduationCap, Plus, Search } from "lucide-react"
import {
  siCloudflare,
  siFigma,
  siLinear,
  siNotion,
  siSentry,
  siStripe,
  siSupabase,
  siVercel,
  type SimpleIcon,
} from "simple-icons"
import type { McpSettingsEntry } from "../../protocol/configuration.ts"
import type { McpServerSummary } from "../../protocol/connections.ts"
import type { Message } from "../i18n/messages.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { Button } from "./ui/button.tsx"
import "./mcp-marketplace.css"

const categories = [
  "Work & design",
  "Development",
  "Docs & research",
] as const

export type McpMarketSearch = Readonly<{
  query: string
  category: (typeof categories)[number] | "All"
}>

export type McpPreset = Readonly<{
  id: string
  title: string
  description: Message
  category: (typeof categories)[number]
  url: string
  icon: SimpleIcon | typeof BookOpen
  signIn: boolean
}>

// Only hosted HTTP endpoints. Browsing does not contact providers, download
// packages, or run commands. Account authorization stays with the MCP client.
const presets: readonly McpPreset[] = [
  {
    id: "notion",
    title: "Notion",
    icon: siNotion,
    category: "Work & design",
    description: "Search your workspace and update pages and databases.",
    url: "https://mcp.notion.com/mcp",
    signIn: true,
  },
  {
    id: "figma",
    title: "Figma",
    icon: siFigma,
    category: "Work & design",
    description: "Read design files, components and layout details.",
    url: "https://mcp.figma.com/mcp",
    signIn: true,
  },
  {
    id: "deepwiki",
    title: "DeepWiki",
    icon: BookOpen,
    category: "Docs & research",
    description: "Ask questions about code in public GitHub repositories.",
    url: "https://mcp.deepwiki.com/mcp",
    signIn: false,
  },
  {
    id: "linear",
    title: "Linear",
    icon: siLinear,
    category: "Work & design",
    description: "Find issues and keep project progress up to date.",
    url: "https://mcp.linear.app/mcp",
    signIn: true,
  },
  {
    id: "sentry",
    title: "Sentry",
    icon: siSentry,
    category: "Development",
    description: "Investigate production errors and trace their causes.",
    url: "https://mcp.sentry.dev/mcp",
    signIn: true,
  },
  {
    id: "supabase",
    title: "Supabase",
    icon: siSupabase,
    category: "Development",
    description: "Inspect database tables and run read-only queries.",
    url: "https://mcp.supabase.com/mcp?read_only=true",
    signIn: true,
  },
  {
    id: "vercel",
    title: "Vercel",
    icon: siVercel,
    category: "Development",
    description: "Check deployments, inspect logs and troubleshoot builds.",
    url: "https://mcp.vercel.com",
    signIn: true,
  },
  {
    id: "microsoft-learn",
    title: "Microsoft Learn",
    icon: GraduationCap,
    category: "Docs & research",
    description: "Find Microsoft documentation and code samples.",
    url: "https://learn.microsoft.com/api/mcp",
    signIn: false,
  },
  {
    id: "cloudflare-docs",
    title: "Cloudflare Docs",
    icon: siCloudflare,
    category: "Docs & research",
    description: "Look up Workers, networking and DNS guides.",
    url: "https://docs.mcp.cloudflare.com/mcp",
    signIn: false,
  },
  {
    id: "stripe",
    title: "Stripe",
    icon: siStripe,
    category: "Development",
    description: "Look up payments, customers and subscriptions.",
    url: "https://mcp.stripe.com",
    signIn: true,
  },
]

const presetsByUrl = new Map(
  presets.map((preset) => [new URL(preset.url).href, preset]),
)

export function presetForUrl(url: string | undefined) {
  const endpoint = url && URL.parse(url)?.href
  return endpoint ? presetsByUrl.get(endpoint) : undefined
}

export function McpServiceIcon({ preset }: Readonly<{ preset: McpPreset }>) {
  const Icon = preset.icon
  if (typeof Icon !== "object" || !("path" in Icon))
    return <Icon size={23} color="#357eca" />
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width="22"
      height="22"
      fill={
        Icon.hex === "000000" || Icon === siSentry
          ? "currentColor"
          : `#${Icon.hex}`
      }
    >
      <path d={Icon.path} />
    </svg>
  )
}

export function McpMarketplace({
  search,
  setSearch,
  entries,
  servers,
  writable,
  pending,
  connect,
  manage,
  login,
  custom,
}: Readonly<{
  search: McpMarketSearch
  setSearch(search: McpMarketSearch): void
  entries: ReadonlyMap<string, McpSettingsEntry>
  servers: readonly McpServerSummary[] | undefined
  writable: boolean
  pending: string | undefined
  connect(preset: McpPreset): void
  manage(name: string): void
  login(name: string): void
  custom(): void
}>) {
  const { t } = useTranslation()
  const term = search.query.trim().toLowerCase()
  const matches = presets.filter(
    (preset) =>
      (search.category === "All" || preset.category === search.category) &&
      [
        preset.title,
        preset.url,
        preset.description,
        t(preset.description),
        t(preset.category),
      ].some((text) => text.toLowerCase().includes(term)),
  )
  const installed = new Map<McpPreset, string>()
  for (const [name, entry] of entries) {
    const preset = presetForUrl(entry.url)
    if (preset) installed.set(preset, name)
  }
  return (
    <section className="mcp-market" aria-label={t("Service marketplace")}>
      <label className="mcp-market-search">
        <Search size={16} />
        <input
          type="search"
          value={search.query}
          onChange={(e) => setSearch({ ...search, query: e.target.value })}
          aria-label={t("Search services")}
          placeholder={t("Search by service name or task")}
        />
      </label>
      <div className="mcp-filters">
        {(["All", ...categories] as const).map((category) => (
          <button
            type="button"
            key={category}
            aria-pressed={search.category === category}
            onClick={() => setSearch({ ...search, category })}
          >
            {t(category)}
          </button>
        ))}
      </div>
      <ul className="mcp-market-grid">
        {matches.map((preset) => {
          const name = installed.get(preset)
          const entry = name ? entries.get(name) : undefined
          const server = name
            ? servers?.find((item) => item.name === name)
            : undefined
          const disabled = entry?.enabled === false
          const waiting =
            server?.loginState === "pending" || pending === `login:${name}`
          const needsLogin =
            !!entry &&
            !disabled &&
            preset.signIn &&
            !server?.authenticated &&
            !entry.http_headers &&
            !entry.env_http_headers &&
            !entry.bearer_token_env_var
          return (
            <li key={preset.id} className="mcp-service">
              <div className="mcp-service-line">
                <span className="mcp-logo">
                  <McpServiceIcon preset={preset} />
                </span>
                <div className="min-w-0 flex-1">
                  <strong>{preset.title}</strong>
                  <small title={preset.url}>
                    {new URL(preset.url).hostname}
                  </small>
                </div>
                {name && !needsLogin ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    className={disabled ? undefined : "mcp-added"}
                    aria-label={t("Manage {0}", preset.title)}
                    title={t("Manage {0}", preset.title)}
                    onClick={() => manage(name)}
                    disabled={!!pending}
                  >
                    {!disabled && <Check />}
                    {disabled ? t("Disabled") : t("Already added")}
                  </Button>
                ) : (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={!writable || !!pending || waiting}
                    aria-label={
                      name
                        ? t("Log in to {0}", preset.title)
                        : t("Connect {0}", preset.title)
                    }
                    onClick={() => (name ? login(name) : connect(preset))}
                  >
                    {!name && <Plus />}
                    {waiting ? t("Pending") : name ? t("Log in") : t("Connect")}
                  </Button>
                )}
              </div>
              <p>{t(preset.description)}</p>
              {waiting ||
              server?.loginState === "failed" ||
              server?.authenticated ||
              preset.signIn ? (
                <small>
                  {waiting
                    ? t("Waiting for sign-in in your browser…")
                    : server?.loginState === "failed"
                      ? t("Sign-in failed. Try logging in again.")
                      : server?.authenticated
                        ? t("Signed in")
                        : needsLogin
                          ? t("Added · sign in to finish")
                          : t("Sign in with {0}", preset.title)}
                </small>
              ) : null}
            </li>
          )
        })}
      </ul>
      {!matches.length && (
        <p role="status" className="settings-hint text-center">
          {t("No matching services.")}
        </p>
      )}
      <div className="mcp-market-footer">
        {t("Looking for another service?")}
        <Button
          size="sm"
          variant="link"
          disabled={!writable || !!pending}
          onClick={custom}
        >
          {t("Add by URL or command")}
        </Button>
      </div>
    </section>
  )
}
