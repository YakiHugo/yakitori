import { useState } from "react"
import type { McpSettingsEntry } from "../../protocol/configuration.ts"
import type { McpToolSummary } from "../../protocol/connections.ts"
import { useTranslation } from "../i18n/use-translation.ts"
import { Button } from "./ui/button.tsx"
import { Select } from "./ui/select.tsx"

type Policy = Pick<McpSettingsEntry, "enabled_tools" | "disabled_tools">
function allowed(policy: Policy, name: string) {
  return (
    !policy.disabled_tools?.includes(name) &&
    (policy.enabled_tools?.includes(name) ?? true)
  )
}

export function McpTools({
  catalog,
  entry,
  own,
  base,
  saving,
  save,
  discover,
}: Readonly<{
  catalog: readonly McpToolSummary[] | undefined
  entry: McpSettingsEntry
  own: McpSettingsEntry
  base: McpSettingsEntry | undefined
  saving: boolean
  save(value: McpSettingsEntry): void
  discover(): Promise<readonly McpToolSummary[]>
}>) {
  const { t } = useTranslation()
  const [loaded, setLoaded] = useState<readonly McpToolSummary[]>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const tools = catalog ?? loaded
  const names = new Map(tools?.map((tool) => [tool.name, tool.description]))
  for (const name of [
    ...(entry.enabled_tools ?? []),
    ...(entry.disabled_tools ?? []),
  ])
    if (!names.has(name)) names.set(name, undefined)
  const keys = [...names.keys()]
  const strict = entry.enabled_tools !== undefined
  function update(
    enabled: readonly string[] | undefined,
    disabled: readonly string[],
  ) {
    const next = { ...own }
    if (
      enabled !== undefined &&
      JSON.stringify(enabled) !== JSON.stringify(base?.enabled_tools)
    )
      next.enabled_tools = enabled
    else delete next.enabled_tools
    if (JSON.stringify(disabled) !== JSON.stringify(base?.disabled_tools ?? []))
      next.disabled_tools = disabled
    else delete next.disabled_tools
    save(next)
  }
  function toggle(name: string) {
    const allow = entry.enabled_tools
    const deny = entry.disabled_tools ?? []
    if (allowed(entry, name)) {
      if (allow)
        update(
          allow.filter((n) => n !== name),
          deny,
        )
      else update(undefined, [...deny, name])
    } else
      update(
        allow && !allow.includes(name) ? [...allow, name] : allow,
        deny.filter((n) => n !== name),
      )
  }
  async function load() {
    setPending(true)
    setError("")
    try {
      setLoaded(await discover())
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : t("Could not discover tools."),
      )
    } finally {
      setPending(false)
    }
  }
  const rules = (["enabled_tools", "disabled_tools"] as const).flatMap((key) =>
    own[key] ? [`${key} = ${JSON.stringify(own[key])}`] : [],
  )
  const onlyRules = base && Object.keys(own).length === rules.length
  return (
    <div className="mcp-tools">
      <div className="mcp-line">
        <strong>{t("Tool permissions")}</strong>
        <Select
          size="sm"
          aria-label={t("Default tool policy")}
          value={strict ? "allow" : "deny"}
          disabled={saving || pending || !tools || !!base?.enabled_tools}
          onValueChange={(mode) =>
            update(
              mode === "allow"
                ? keys.filter((name) => allowed(entry, name))
                : undefined,
              keys.filter((name) => !allowed(entry, name)),
            )
          }
          options={[
            { value: "deny", label: t("Allow new tools by default") },
            { value: "allow", label: t("Only allow selected tools") },
          ]}
        />
      </div>
      {base?.enabled_tools && (
        <p>
          {t(
            "This project inherits the global allowlist policy. You can adjust individual tools here.",
          )}
        </p>
      )}
      {!catalog && (
        <div className="mcp-line">
          <p>
            {entry.enabled === false
              ? t("Enable the server to discover tools.")
              : entry.command
                ? t("Discovery starts the configured local process.")
                : t("Discovery connects to the saved server.")}
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={pending || saving || entry.enabled === false}
            onClick={() => void load()}
          >
            {pending
              ? t("Connecting…")
              : loaded
                ? t("Refresh tools")
                : t("Discover tools")}
          </Button>
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {tools?.length === 0 && (
        <p>{t("This server did not report any tools.")}</p>
      )}
      {keys.map((name) => (
        <label className="mcp-line mcp-tool" key={name}>
          <span>
            <code>{name}</code>
            {names.get(name) && <small>{names.get(name)}</small>}
          </span>
          <input
            type="checkbox"
            role="switch"
            aria-checked={allowed(entry, name)}
            aria-label={name}
            className="settings-switch"
            disabled={saving || pending}
            checked={allowed(entry, name)}
            onChange={() => toggle(name)}
          />
        </label>
      ))}
      {!!rules.length && (
        <div className="mcp-line mcp-policy">
          <code>{rules.join("\n")}</code>
          {!onlyRules && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={saving}
              onClick={() => {
                const next = { ...own }
                delete next.enabled_tools
                delete next.disabled_tools
                save(next)
              }}
            >
              {base ? t("Inherit tool rules") : t("Restore defaults")}
            </Button>
          )}
        </div>
      )}
    </div>
  )
}
