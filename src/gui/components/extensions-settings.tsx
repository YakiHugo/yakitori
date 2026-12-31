import { ChevronDown, Search } from "lucide-react"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { ExtensionScopeParams } from "../../protocol/extensions.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { getAppRpcClient } from "../lib/rpc-client.ts"
import {
  useSessionStore,
  useSidebarStore,
  useUiOverlayStore,
} from "../store/renderer-stores.ts"
import type { ExtensionsTab } from "../store/ui-overlay-store.ts"
import { HooksSettings } from "./hooks-settings.tsx"
import { type McpEmbeddedControls, McpSettings } from "./mcp-settings.tsx"
import { SkillsSettings } from "./skills-settings.tsx"
import { Button } from "./ui/button.tsx"
import "./extensions-settings.css"

export function ExtensionsSettings() {
  const { t } = useTranslation()
  const apiBase = useSessionStore((s) => s.apiBase)
  const session = useSessionStore((s) => s.selectedSession)
  const project = useSidebarStore((s) =>
    s.projects.find((p) => p.id === (session?.projectId ?? s.currentProject)),
  )
  const tab = useUiOverlayStore((s) => s.extensionsTab)
  const setTab = useUiOverlayStore((s) => s.setExtensionsTab)
  const cwd = session?.workingDirectory
  const root = project?.roots
    .filter((path) => !cwd || cwd === path || cwd.startsWith(`${path}/`))
    .sort((a, b) => b.length - a.length)[0]
  const scope: ExtensionScopeParams = useMemo(
    () =>
      session?.id
        ? { sessionId: session.id }
        : project && root
          ? { projectId: project.id, root }
          : {},
    [session?.id, project, root],
  )
  const scopeKey = JSON.stringify(scope)

  const [query, setQuery] = useState("")
  const [addOpen, setAddOpen] = useState(false)
  const [mcpBrowsing, setMcpBrowsing] = useState<boolean>()
  const [mcpEffectiveBrowsing, setMcpEffectiveBrowsing] = useState(false)
  const [mcpWritable, setMcpWritable] = useState(true)
  const [pendingAdd, setPendingAdd] = useState<"mcp" | "skill-dir" | "hook">()
  const [counts, setCounts] = useState<{
    skills?: number | undefined
    mcp?: number | undefined
    hooks?: number | undefined
  }>({})
  const menuRef = useRef<HTMLDivElement>(null)

  // Prefetch counts for inactive tabs so the single pill bar shows accurate numbers immediately.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Refetch tab counts when scope changes.
  useEffect(() => {
    let active = true
    const client = getAppRpcClient(apiBase)
    void Promise.allSettled([
      client.request("extensions/skills/list", scope),
      client.request("mcp/status", scope),
      client.request("extensions/hooks/list", scope),
    ]).then(([skills, mcp, hooks]) => {
      if (!active) return
      setCounts((prev) => ({
        skills:
          skills.status === "fulfilled"
            ? skills.value.skills.length
            : prev.skills,
        mcp: mcp.status === "fulfilled" ? mcp.value.servers.length : prev.mcp,
        hooks:
          hooks.status === "fulfilled" ? hooks.value.hooks.length : prev.hooks,
      }))
    })
    return () => {
      active = false
    }
  }, [apiBase, scopeKey])

  useEffect(() => {
    if (!addOpen) return
    const onPointerDown = (event: MouseEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setAddOpen(false)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setAddOpen(false)
    }
    window.addEventListener("mousedown", onPointerDown)
    window.addEventListener("keydown", onKeyDown)
    return () => {
      window.removeEventListener("mousedown", onPointerDown)
      window.removeEventListener("keydown", onKeyDown)
    }
  }, [addOpen])

  const switchTab = useCallback(
    (next: ExtensionsTab) => {
      setTab(next)
      setQuery("")
      setAddOpen(false)
    },
    [setTab],
  )

  const onSkillsCount = useCallback(
    (count: number | undefined) =>
      setCounts((prev) => (prev.skills === count ? prev : { ...prev, skills: count })),
    [],
  )
  const onMcpCount = useCallback(
    (count: number | undefined) =>
      setCounts((prev) => (prev.mcp === count ? prev : { ...prev, mcp: count })),
    [],
  )
  const onHooksCount = useCallback(
    (count: number | undefined) =>
      setCounts((prev) => (prev.hooks === count ? prev : { ...prev, hooks: count })),
    [],
  )

  const clearPendingAdd = useCallback(() => setPendingAdd(undefined), [])

  const mcpEmbedded: McpEmbeddedControls = useMemo(
    () => ({
      query,
      setQuery,
      browsing: mcpBrowsing,
      setBrowsing: setMcpBrowsing,
      openAdd: pendingAdd === "mcp",
      onAddHandled: clearPendingAdd,
      onCountChange: onMcpCount,
      onWritableChange: setMcpWritable,
      onBrowsingChange: setMcpEffectiveBrowsing,
    }),
    [query, mcpBrowsing, pendingAdd, clearPendingAdd, onMcpCount],
  )

  const searchPlaceholder =
    tab === "skills"
      ? t("Search skills")
      : tab === "mcp"
        ? t("Search MCP servers")
        : t("Search hooks")

  return (
    <>
      <div className="ext-header">
        <div>
          <h2 className="settings-title">{t("Extensions")}</h2>
          <p className="ext-sub">{t("Manage skills, MCP and hooks")}</p>
        </div>
        <div className="ext-header-actions" ref={menuRef}>
          {tab === "mcp" && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setMcpBrowsing(!mcpEffectiveBrowsing)
                setQuery("")
              }}
            >
              {mcpEffectiveBrowsing ? t("My servers") : t("Browse catalog")}
            </Button>
          )}
          <Button
            size="sm"
            aria-expanded={addOpen}
            aria-haspopup="menu"
            onClick={() => setAddOpen((open) => !open)}
          >
            {t("Add")}
            <ChevronDown size={14} />
          </Button>
          {addOpen && (
            <div className="ext-add-menu" role="menu">
              <button
                type="button"
                role="menuitem"
                disabled={tab === "mcp" && !mcpWritable}
                onClick={() => {
                  setAddOpen(false)
                  setTab("mcp")
                  setMcpBrowsing(false)
                  setPendingAdd("mcp")
                }}
              >
                {t("Add MCP server")}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setAddOpen(false)
                  setTab("skills")
                  setPendingAdd("skill-dir")
                }}
              >
                {t("Add skill directory")}
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setAddOpen(false)
                  setTab("hooks")
                  setPendingAdd("hook")
                }}
              >
                {t("Add hook")}
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="ext-controls">
        <div className="ext-tabs">
          <button
            type="button"
            aria-pressed={tab === "skills"}
            onClick={() => switchTab("skills")}
          >
            {t("Skills")}
            {counts.skills !== undefined && (
              <span aria-hidden>{counts.skills}</span>
            )}
          </button>
          <button
            type="button"
            aria-pressed={tab === "mcp"}
            onClick={() => switchTab("mcp")}
          >
            {t("MCP")}
            {counts.mcp !== undefined && <span aria-hidden>{counts.mcp}</span>}
          </button>
          <button
            type="button"
            aria-pressed={tab === "hooks"}
            onClick={() => switchTab("hooks")}
          >
            {t("Hooks")}
            {counts.hooks !== undefined && (
              <span aria-hidden>{counts.hooks}</span>
            )}
          </button>
        </div>
        {!(tab === "mcp" && mcpEffectiveBrowsing) && (
          <label className="mcp-market-search mcp-list-search">
            <Search size={15} />
            <input
              type="search"
              value={query}
              placeholder={searchPlaceholder}
              aria-label={searchPlaceholder}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
        )}
      </div>

      {tab === "skills" ? (
        <SkillsSettings
          apiBase={apiBase}
          scope={scope}
          query={query}
          openAdd={pendingAdd === "skill-dir"}
          onAddHandled={clearPendingAdd}
          onCountChange={onSkillsCount}
          onConfigureMcp={(name) => {
            setTab("mcp")
            setMcpBrowsing(false)
            setQuery(name)
          }}
        />
      ) : tab === "mcp" ? (
        <McpSettings embedded={mcpEmbedded} />
      ) : (
        <HooksSettings
          apiBase={apiBase}
          scope={scope}
          cwd={root ?? cwd}
          query={query}
          openAdd={pendingAdd === "hook"}
          onAddHandled={clearPendingAdd}
          onCountChange={onHooksCount}
        />
      )}
    </>
  )
}
